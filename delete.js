/** 轮次删除 —— 纯日志变换，不依赖任何 DSH 运行时模块。
 *
 * 设计要点：
 *   · 只删「整轮」：turn/start 到 turn/end 之间的全部事件，外加轮前那条把
 *     用户消息塞进 inbox 的 agent/inbox/spliced，以及消费它的移除记录。
 *     跨轮的 step/tool 配对因此天然不可能被破坏。
 *   · 删完把幸存事件重排成稠密 seq（0..N-1）、turn 编号重排成 1..M，
 *     其余字段原样保留。
 *   · 交叉引用全部重映射：sourceEventSeqs / surfaceOp.startSeq,endSeq /
 *     messageSeqs / requestSeq / throughSeq / headerSeq / shadowedSeqs /
 *     shadowedRange / targets[].seq / sourceEventSeq。
 *   · 引用被删事件、又没法合理改写的，级联删除（会话标题、translator 结果）；
 *     其他情况一律报错，绝不猜。
 *
 * @module @local/ctx-editor/delete
 */

import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

export const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

const SURFACE_TYPES = new Set(['system/message', 'user/message', 'developer/message', 'assistant/message', 'tool/result'])
const TITLE_TYPES = new Set(['session/title', 'session/title-llm-request'])

/** 「模型思考块」包含的事件：助手消息、工具调用/结果、任务记录、重试和翻译派生事件。 */
const MODEL_BLOCK_TYPES = new Set([
  'assistant/message',
  'tool/call',
  'tool/result',
  'job/registered',
  'job/settled',
  'assistant/attempt',
  'llm/retry',
  'llm/retry-started',
  'tool/ptc-dispatch-start',
  'tool/ptc-dispatch',
  'plugin:translator/request',
  'plugin:translator/result',
])

/** 事件对应的消息 id。只覆盖带稳定消息身份的事件。 */
function messageIdOfEvent(event) {
  if (event?.type === 'user/message') return event.data?.id
  if (event?.type === 'assistant/message' || event?.type === 'tool/result'
    || event?.type === 'system/message' || event?.type === 'developer/message') {
    return event.data?.message?.id
  }
  return undefined
}

// ---------- 物理帧编解码 ----------

/** 把整份 zstd 文件拆成帧，每帧若干 JSON 行。 */
export function decodeFrames(buf) {
  const bytes = Buffer.isBuffer(buf) ? buf : fs.readFileSync(buf)
  const offsets = []
  for (let i = bytes.indexOf(ZSTD_MAGIC, 0); i !== -1; i = bytes.indexOf(ZSTD_MAGIC, i + 4)) offsets.push(i)
  if (offsets.length === 0) throw new Error('文件里找不到 zstd 帧')
  const frames = []
  for (let k = 0; k < offsets.length; k++) {
    const start = offsets[k]
    const end = k + 1 < offsets.length ? offsets[k + 1] : bytes.length
    const text = zlib.zstdDecompressSync(bytes.subarray(start, end)).toString('utf8')
    const rows = text.split('\n')
    const trailing = rows.at(-1) === ''
    if (trailing) rows.pop()
    frames.push({ rows, trailing })
  }
  return frames
}

/**
 * 按原有帧布局重新编码：首帧仍是单独一行 header，其余帧沿用原来的容量，
 * 装不下就再加帧。全是空行的帧直接丢掉。
 */
export function encodeFrames(frames, eventLines) {
  if (frames.length === 0) throw new Error('日志没有任何帧')
  if (frames[0].rows.length !== 1) throw new Error('首帧不是恰好一行 header')

  const capacities = frames.slice(1).map(frame => frame.rows.filter(row => row !== '').length)
  const parts = [zlib.zstdCompressSync(Buffer.from(frames[0].rows[0] + '\n', 'utf8'))]

  let cursor = 0
  let index = 0
  const push = rows => {
    if (rows.length === 0) return
    parts.push(zlib.zstdCompressSync(Buffer.from(rows.join('\n') + '\n', 'utf8')))
  }
  while (cursor < eventLines.length) {
    let size = capacities[index] ?? (capacities.at(-1) ?? 1)
    if (!Number.isInteger(size) || size < 1) size = 1
    push(eventLines.slice(cursor, cursor + size))
    cursor += size
    index += 1
  }
  // 删完还剩若干空帧时，保持写 0 个额外帧即可 —— 上面的循环不会为它们产出字节。
  return Buffer.concat(parts)
}

// ---------- 轮次区间 ----------

/**
 * 只找出 turn 区间。整轮删除不需要理解 step/tool，因为幸存轮次的
 * 内部结构完全没动，只有 seq / turn 编号变了。
 * @returns {{ regions: Array<{ turn: number, start: number, end: number }>, problem: string | null }}
 */
export function turnRegions(events) {
  const regions = []
  let open = null
  for (const event of events) {
    if (event.type === 'turn/start') {
      if (open !== null) return { regions, problem: `第 ${event.seq} 条又开了新轮，但 turn ${open.turn} 还没结束` }
      open = { turn: event.data?.turn, start: event.seq, end: -1 }
      regions.push(open)
    } else if (event.type === 'turn/end') {
      if (open === null) return { regions, problem: `第 ${event.seq} 条的 turn/end 找不到对应的 turn/start` }
      if (event.data?.turn !== open.turn) return { regions, problem: `第 ${event.seq} 条的 turn/end 关的是 turn ${event.data?.turn}，实际开着的是 turn ${open.turn}` }
      if (open.end !== -1) return { regions, problem: `turn ${open.turn} 重复结束` }
      open.end = event.seq
      open = null
    }
  }
  if (open !== null) return { regions, problem: `turn ${open.turn} 还在进行中（会话未到轮次边界，稍后再删）` }
  for (const region of regions) {
    if (region.end < region.start) return { regions, problem: `turn ${region.turn} 的区间不完整` }
  }
  return { regions, problem: null }
}

// ---------- inbox 配对 ----------

/**
 * 重放 agent/inbox/spliced，记录每条 splice 插入/移除了哪些消息。
 * 只关心队列内容，不关心 claim 结算。
 */
export function foldInbox(events) {
  const queues = new Map()
  const records = []
  for (const event of events) {
    if (event.type !== 'agent/inbox/spliced') continue
    const data = event.data ?? {}
    const target = data.target ?? 'next-turn'
    let queue = queues.get(target)
    if (queue === undefined) { queue = []; queues.set(target, queue) }
    const start = Math.min(Math.max(Number(data.start) || 0, 0), queue.length)
    const want = Math.max(Number(data.removedCount) || 0, 0)
    const count = Math.min(want, queue.length - start)
    const removed = queue.splice(start, count)
    const inserted = Array.isArray(data.inserted) ? data.inserted : []
    queue.splice(start, 0, ...inserted)
    records.push({
      seq: event.seq,
      target,
      insertedIds: inserted.map(message => message?.id),
      removedIds: removed.map(message => message?.id),
    })
  }
  return { records }
}

// ---------- 主入口 ----------

/**
 * 找出会话的保护头：surface 上第一个 system/message 的 seq。
 * 没有系统提示头的会话返回 -1。
 */
export function protectedHeadOf(events) {
  const surfaces = []
  let head = -1
  for (const event of events) {
    if (!SURFACE_TYPES.has(event.type)) continue
    const isSystem = event.type === 'system/message'
    const operation = event.surfaceOp ?? 'append'
    if (operation === 'append') {
      if (isSystem && surfaces.length === 0) head = event.seq
      surfaces.push(event.seq)
      continue
    }
    const start = surfaces.indexOf(operation.startSeq)
    const end = surfaces.indexOf(operation.endSeq)
    if (start < 0 || end < start) return head
    const removed = surfaces.slice(start, end + 1)
    if (head >= 0 && removed.includes(head)) {
      if (event.type === 'system/message' && removed.length === 1) head = event.seq
      else return -2 // 结构已经乱了，交给 selfCheck 报
    }
    surfaces.splice(start, removed.length, event.seq)
  }
  return head
}

/**
 * 算出删掉指定轮次之后的日志。
 *
 * @param {Array<object>} events 完整事件数组（header 之外，seq 应已稠密）
 * @param {number[]} targetTurns 要删除的轮次号（从 1 开始）
 * @returns {{ ok: true, events: object[], deletedSeqs: number[], deletedTurns: number[], turnMap: Map<number, number> }
 *          | { ok: false, code: string, reason: string }}
 */
export function planTurnDeletion(events, targetTurns, options = {}) {
  const fail = (code, reason) => ({ ok: false, code, reason })
  const keepPrompt = options?.keepPrompt === true
  const purge = options?.purge === true || keepPrompt

  const wanted = [...new Set((targetTurns ?? []).map(Number))].sort((a, b) => a - b)
  if (wanted.length === 0) return fail('EMPTY', '没有指定要删除的轮次')
  for (const turn of wanted) {
    if (!Number.isInteger(turn) || turn < 1) return fail('BAD_TURN', `轮次号必须是正整数，收到 ${JSON.stringify(turn)}`)
  }
  const wantedSet = new Set(wanted)

  // seq 必须是稠密且与下标一致，否则后面所有的重映射都会错位
  for (let index = 0; index < events.length; index++) {
    if (events[index]?.seq !== index) return fail('NOT_DENSE', `第 ${index} 条事件的 seq 是 ${events[index]?.seq}，日志不稠密`)
  }

  const { regions, problem } = turnRegions(events)
  if (problem !== null) return fail('NOT_IDLE', problem)
  if (regions.length === 0) return fail('NO_TURN', '这份日志里没有任何轮次')

  const known = new Map(regions.map(region => [region.turn, region]))
  for (const turn of wanted) {
    if (!known.has(turn)) return fail('NO_SUCH_TURN', `没有第 ${turn} 轮（现有 1..${regions.length}）`)
  }

  const deleted = new Set()
  const keptPromptSeqs = new Set()
  for (const turn of wanted) {
    const region = known.get(turn)
    for (let seq = region.start; seq <= region.end; seq++) {
      const event = events[seq]
      // keepPrompt：把该轮的真人提问从删除集里摘出来（它成为轮外的 orphan 事件）。
      // 其余一切（turn/step 骨架、模型块、工具、注入、request/header…）照删。
      if (keepPrompt && event.type === 'user/message' && event.data?.source?.kind === 'user'
        && typeof event.data?.id === 'string') {
        keptPromptSeqs.add(seq)
        continue
      }
      deleted.add(seq)
    }
  }

  // ① 轮前插入：把本轮用户消息塞进 inbox 的那条 splice 必须一起删，
  //    否则重放时消息会「复活」但没有任何轮次消费它。
  //    keepPrompt 模式同理：保留的提问如果还挂在 inbox 里，下一轮会被再消费一次。
  const { records } = foldInbox(events)
  const humanIds = new Set()
  for (const seq of deleted) {
    const event = events[seq]
    if (event.type === 'user/message' && event.data?.source?.kind === 'user' && typeof event.data?.id === 'string') {
      humanIds.add(event.data.id)
    }
  }
  for (const seq of keptPromptSeqs) {
    const event = events[seq]
    if (typeof event.data?.id === 'string') humanIds.add(event.data.id)
  }
  for (const record of records) {
    const touchesInserted = record.insertedIds.some(id => humanIds.has(id))
    const touchesRemoved = record.removedIds.some(id => humanIds.has(id))
    if (!touchesInserted && !touchesRemoved) continue
    const otherInserted = record.insertedIds.filter(id => !humanIds.has(id))
    const otherRemoved = record.removedIds.filter(id => !humanIds.has(id))
    if (otherInserted.length > 0 || otherRemoved.length > 0) {
      return fail(
        'INBOX_MIXED',
        `第 ${record.seq} 条 inbox 记录同时牵涉其他消息（插入 ${otherInserted.length}，移除 ${otherRemoved.length}），不支持部分改写`,
      )
    }
    // 插入事件在轮外（轮前），移除事件在轮内；两者都进删除集
    deleted.add(record.seq)
  }

  // ② 标题：messageSeqs 指向被删消息只能整条级联，没有可用的替代引用
  for (const event of events) {
    if (!TITLE_TYPES.has(event.type)) continue
    const seqs = event.data?.messageSeqs
    if (!Array.isArray(seqs)) continue
    if (seqs.some(seq => deleted.has(seq))) deleted.add(event.seq)
  }

  // ②b 保护头：第一个 surface 的 system/message 删掉之后，后面再有
  //     system/message 就失去了依托，日志会不合法。普通模式直接拒绝，
  //     不给用户一个「删完打不开」的结果。
  //     彻底删除模式不在这里提前拒绝：删完是否还有幸存 system/message 需要
  //     新头，由最后的 selfCheck 按真实结果判定。典型情况是保护头是一条
  //     replace 投影：删掉它后原始系统头会重新成为 surface 头（合法）；
  //     如果连原始头所在轮次也一起删，则剩下的 system/message 没有依托。
  //     彻底删除模式改在删完之后按真实幸存事件模拟一遍 surface 头（见 ④ 之后的
  //     headProblemAfterDeletion），只在确实会失去依托时拒绝。
  const headSeq = protectedHeadOf(events)
  if (!purge && headSeq >= 0 && deleted.has(headSeq)) {
    return fail('PROTECTED_HEAD', `第 ${headSeq} 条是会话的系统提示头（第一个上下文节点），删掉会让后续系统消息失去依托，不能删这一轮`)
  }

  // ②c 彻底删除模式：清理「不属于任何轮次、但只服务被删轮次」的辅助记录。
  //    只按可确定的位置/引用归属清理，不猜内容。
  if (purge) {
    const wantedSet = new Set(wanted)
    const insideTurns = seq => regions.some(region => seq >= region.start && seq <= region.end)
    const precedingTurn = seq => {
      let owner = null
      for (const region of regions) {
        if (region.end < seq) owner = region.turn
        else if (region.start > seq) break
      }
      return owner
    }
    const followingTurn = seq => {
      for (const region of regions) {
        if (region.start > seq) return region.turn
      }
      return null
    }

    // 插件的编辑/隐藏操作记录：目标消息已经随删轮消失的记录整条删掉
    const aliveIds = new Set()
    for (const event of events) {
      if (deleted.has(event.seq)) continue
      const id = messageIdOfEvent(event)
      if (id !== undefined) aliveIds.add(id)
    }
    for (const event of events) {
      if (event.type !== 'plugin:ctx-editor/op') continue
      if (deleted.has(event.seq)) continue
      const target = event.data?.target
      if (typeof target === 'string' && !aliveIds.has(target)) deleted.add(event.seq)
    }

    // 轮外的 translator 事件：位置归属前面最近的那一轮，前一被删则一起删
    for (const event of events) {
      if (event.type !== 'plugin:translator/request' && event.type !== 'plugin:translator/result') continue
      if (deleted.has(event.seq) || insideTurns(event.seq)) continue
      const owner = precedingTurn(event.seq)
      if (owner !== null && wantedSet.has(owner)) deleted.add(event.seq)
    }

    // 轮外的 model/selection：只清「紧接着进入被删轮」的那条（时间上紧贴下一轮
    // 开始，说明是这一轮启动前选的模型）；早已过去、与后续轮次无直接关系的
    // 模型选择记录不动。
    const nextTurnStartTime = new Map()
    for (const region of regions) {
      const startEvent = events[region.start]
      if (startEvent?.type === 'turn/start' && typeof startEvent.time === 'number') {
        nextTurnStartTime.set(region.turn, startEvent.time)
      }
    }
    const nearNextTurn = event => {
      const owner = followingTurn(event.seq)
      if (owner === null || !wantedSet.has(owner)) return false
      const startTime = nextTurnStartTime.get(owner)
      if (typeof startTime !== 'number' || typeof event.time !== 'number') return false
      return startTime - event.time >= 0 && startTime - event.time <= 5 * 60 * 1000
    }
    for (const event of events) {
      if (event.type !== 'model/selection') continue
      if (deleted.has(event.seq) || insideTurns(event.seq)) continue
      if (nearNextTurn(event)) deleted.add(event.seq)
    }
  }

  // ③ translator 结果：requestSeq 指向被删请求就跟着删
  for (const event of events) {
    if (event.type !== 'plugin:translator/result') continue
    const requestSeq = event.data?.requestSeq
    if (typeof requestSeq === 'number' && deleted.has(requestSeq)) deleted.add(event.seq)
  }

  // 压缩记录与轮次辅助记录（llm/retry、workspace/changes、translator）的协调级联
  const pruneSeqs = reconcileAuxiliary(events, deleted, true)
  cascadeTranslatorPairs(events, deleted)

  // ④ delivery 确认标记：throughSeq 之前全被删掉时它就没意义了，整条丢掉。
  //    丢掉会让其他标记的 throughSeq 位置变化，所以循环到稳定为止。
  for (;;) {
    const survivors = []
    for (let seq = 0; seq < events.length; seq++) if (!deleted.has(seq)) survivors.push(seq)
    const remap = new Map(survivors.map((oldSeq, newSeq) => [oldSeq, newSeq]))
    const dead = []
    for (const seq of survivors) {
      const event = events[seq]
      if (event.type !== 'session-log-deepseek/delivery-accepted') continue
      if (typeof event.data?.throughSeq !== 'number') continue
      let mapped = -1
      for (let probe = Math.min(event.data.throughSeq, events.length - 1); probe >= 0; probe--) {
        if (deleted.has(probe)) continue
        const value = remap.get(probe)
        if (value !== undefined) { mapped = value; break }
      }
      if (mapped < 0) dead.push(seq)
    }
    if (dead.length === 0) break
    for (const seq of dead) deleted.add(seq)
  }

  // ②b' 保护头复核（purge / keepPrompt）：删完之后按幸存的 surface 事件重新模拟一遍
  //     「受保护的系统头」。只有确实会让某条 system/message 失去依托时才拒绝，
  //     并指出该把哪一轮一起删。替换型系统头（surfaceOp replace 7-7）被删掉后
  //     原始系统头会重新成为 surface 头，这种是合法的，不会被拦。
  if (purge) {
    const headProblem = headProblemAfterDeletion(events, deleted, regions)
    if (headProblem !== null) return fail('PROTECTED_HEAD', headProblem)
    // 任何删除模式都适用：删完后若 surface 非空，第一位必须仍有受保护的 system/message 头。
    // 否则下一轮 DSH 追加新 system/message 时会落在幸存的 user/message 后面（无保护头的 system/message），
    // 整份日志随即被官方校验器与后续 selfCheck 拒绝（当场没有 system/message 时校验器是看不出来的）。
    // 替换型系统头被删后原始头浮回第一位（head >= 0）属于安全情况，仍然允许。
    {
      const state = survivingSurfaceHead(events, deleted)
      if (!state.safe) {
        return fail('PROTECTED_HEAD', '删完会把最后的系统提示头删掉，但 surface 上还留着其他轮的用户提问；下一轮重新注入系统提示后会失去保护头依托（官方校验与后续删除都会失败）。如需删除本轮，请连同保留这些提问所需的轮次一起调整，或改用不删系统头骨架的局部模型块删除。')
      }
    }
  }
  // ⑤ 剩下的引用一律重映射；映射不到就报错
  const survivors = []
  for (let seq = 0; seq < events.length; seq++) if (!deleted.has(seq)) survivors.push(seq)
  const remap = new Map(survivors.map((oldSeq, newSeq) => [oldSeq, newSeq]))

  // turn 编号：按幸存 turn/start 的先后重新编 1..M
  const turnMap = new Map()
  let nextTurn = 1
  for (const seq of survivors) {
    if (events[seq].type === 'turn/start') {
      turnMap.set(events[seq].data?.turn, nextTurn)
      nextTurn += 1
    }
  }

  const out = []
  for (const oldSeq of survivors) {
    const result = remapEvent(events[oldSeq], { remap, turnMap, deleted, events, oldSeq, pruneSeqs })
    if (result.ok !== true) return result
    out.push(result.event)
  }
  for (let index = 0; index < out.length; index++) out[index].seq = index

  const check = selfCheck(out)
  if (check !== null) return fail('SELF_CHECK', check)

  return {
    ok: true,
    events: out,
    deletedSeqs: [...deleted].sort((a, b) => a - b),
    deletedTurns: wanted,
    turnMap,
    purged: purge,
  }
}

/**
 * 彻底删除整轮：= 整轮删除 + 清理只服务于被删轮的辅助记录。
 * 不会做磁盘物理擦除。
 * @param {Array<object>} events
 * @param {number[]} targetTurns
 */
export function planPurgeDeletion(events, targetTurns) {
  return planTurnDeletion(events, targetTurns, { purge: true })
}

/**
 * 删除之后，把幸存的 surface 事件按顺序重放一遍，检查「受保护的系统头」规则：
 *   · surface 第一个节点是 system/message → 它成为受保护的系统头；
 *   · 之后再 append system/message 必须已经有受保护的头；
 *   · replace 压掉受保护头时，必须是 system/message 且只压那一个节点。
 *
 * 直接按「删完会怎样」判定，而不是按启发式猜。替换型系统提示头
 * （如 seq 235 的 `replace 7-7`）被删掉后，原始头 seq 7 会重新成为 surface 头，
 * 是合法的，所以这里不会报。
 *
 * @param {Array<object>} events 原始事件
 * @param {Set<number>} deleted 将被删除的 seq 集合
 * @param {Array<{turn:number,start:number,end:number}>} regions 原始轮次区间
 * @returns {string|null} 有问题时返回面向用户的说明
 */
function headProblemAfterDeletion(events, deleted, regions) {
  // ① 幸存的 system/message 如果还引用被删掉的系统头（替换投影），日志会出现
  //    悬空引用 —— 直接给出可执行的说明，而不是留到 remap 阶段报「指向已被删除」。
  for (const event of events) {
    if (deleted.has(event.seq)) continue
    if (event.type !== 'system/message') continue
    const refs = []
    if (Array.isArray(event.sourceEventSeqs)) refs.push(...event.sourceEventSeqs)
    if (event.surfaceOp !== undefined && event.surfaceOp !== 'append') {
      if (event.surfaceOp.startSeq !== undefined) refs.push(event.surfaceOp.startSeq)
      if (event.surfaceOp.endSeq !== undefined) refs.push(event.surfaceOp.endSeq)
    }
    const broken = refs.find(ref => deleted.has(ref))
    if (broken === undefined) continue
    const turnOf = s => regions.find(region => s >= region.start && s <= region.end)?.turn
    const targetTurn = turnOf(event.seq)
    const ownerTurn = turnOf(broken)
    return `删掉${ownerTurn === undefined ? `第 ${broken} 条` : `第 ${ownerTurn} 轮（第 ${broken} 条）`}的系统提示头之后，`
      + `${targetTurn === undefined ? `第 ${event.seq} 条` : `第 ${targetTurn} 轮（第 ${event.seq} 条）`} system/message 的替换投影还指向它，日志会不合法。`
      + (targetTurn === undefined ? '' : `请把第 ${targetTurn} 轮一起删掉`)
  }

  const surfaces = []
  let head = -1
  for (const event of events) {
    if (deleted.has(event.seq)) continue
    if (!SURFACE_TYPES.has(event.type)) continue
    const isSystem = event.type === 'system/message'
    const operation = event.surfaceOp ?? 'append'
    if (operation === 'append') {
      if (isSystem && surfaces.length === 0) head = event.seq
      else if (isSystem && head < 0) {
        return describeHeadProblem(events, regions, deleted, event.seq)
      }
      surfaces.push(event.seq)
      continue
    }
    const start = surfaces.indexOf(operation.startSeq)
    const end = surfaces.indexOf(operation.endSeq)
    // 引用的起止节点被删掉的情况已在上面拦掉；这里找不到就交给 selfCheck
    if (start < 0 || end < start) continue
    const removed = surfaces.slice(start, end + 1)
    if (head >= 0 && removed.includes(head)) {
      if (isSystem && removed.length === 1) head = event.seq
      else return `替换操作会压掉受保护的系统头（第 ${event.seq} 条 ${event.type}）`
    }
    surfaces.splice(start, removed.length, event.seq)
  }
  return null
}

/**
 * 把「某条 system/message 失去依托」翻译成用户能照着做的说明：
 * 指出被删掉的是哪个轮次的系统提示头、哪条幸存消息没有了依托、该把哪一轮一起删掉。
 */
function describeHeadProblem(events, regions, deleted, seq) {
  const turnOf = s => regions.find(region => s >= region.start && s <= region.end)?.turn
  const label = s => {
    const turn = turnOf(s)
    return turn === undefined ? `第 ${s} 条` : `第 ${turn} 轮（第 ${s} 条）`
  }
  const survivingTurn = turnOf(seq)
  const deletedHead = events.find(event => event.type === 'system/message' && deleted.has(event.seq))
  if (deletedHead === undefined) {
    return `删完之后，${label(seq)} system/message 前面没有任何系统提示头撑着，日志会不合法`
  }
  const fix = survivingTurn === undefined ? '' : `。要删就把它（第 ${survivingTurn} 轮）一起删掉`
  return `删掉${label(deletedHead.seq)}的系统提示头之后，${label(seq)} system/message 会失去依托${fix}`
}

/** 把与被删事件成对的 translator 请求/结果一起带走，避免留下孤儿引用。 */
function cascadeTranslatorPairs(events, deleted) {
  for (let changed = true; changed;) {
    changed = false
    for (const event of events) {
      if (event.type === 'plugin:translator/request' && deleted.has(event.seq)) {
        for (const other of events) {
          if (other.type === 'plugin:translator/result' && other.data?.requestSeq === event.seq && !deleted.has(other.seq)) {
            deleted.add(other.seq)
            changed = true
          }
        }
      } else if (event.type === 'plugin:translator/result' && deleted.has(event.seq)
        && typeof event.data?.requestSeq === 'number' && !deleted.has(event.data.requestSeq)) {
        const request = events[event.data.requestSeq]
        if (request?.type === 'plugin:translator/request') {
          deleted.add(request.seq)
          changed = true
        }
      }
    }
  }
}

/** 把删掉空 step 之后剩余的 step 号按每轮 1..K 重排。 */
function renumberSteps(events) {
  const maps = new Map() // turn -> Map<oldStep,newStep>
  const counters = new Map()
  for (const event of events) {
    if (event.type !== 'step/start') continue
    const turn = event.data?.turn
    if (typeof turn !== 'number' || typeof event.data?.step !== 'number') continue
    const next = (counters.get(turn) ?? 0) + 1
    counters.set(turn, next)
    let map = maps.get(turn)
    if (map === undefined) { map = new Map(); maps.set(turn, map) }
    map.set(event.data.step, next)
  }
  const { regions } = turnRegions(events)
  for (const region of regions) {
    for (let seq = region.start; seq <= region.end && seq < events.length; seq++) {
      const event = events[seq]
      const data = event.data
      if (data === undefined || data === null || data.turn !== region.turn || typeof data.step !== 'number') continue
      const map = maps.get(data.turn)
      const mapped = map?.get(data.step)
      if (mapped !== undefined) data.step = mapped
    }
  }
}

/**
 * 删掉某一轮时只保留该轮的真人提问（`user/message`，`source.kind === 'user'`）：
 * 思考块、回复、工具调用/结果、注入消息、request/header、inbox 插拔、
 * turn/step 骨架全部删掉。保留下来的提问落在任何轮次之外（orphan user/message），
 * 仍然留在 surface 上、下一轮模型仍能看到它。
 */
export function planKeepPromptDeletion(events, targetTurns) {
  return planTurnDeletion(events, targetTurns, { keepPrompt: true })
}

/** 是否已经没有任何对话内容（surface 上一个消息都没有了，只剩配置/基础事件）。
 *  用于「删光之后直接删掉整个会话」。 */
export function sessionIsEmpty(events) {
  return !events.some(event => SURFACE_TYPES.has(event.type))
}

/**
 * 局部删除：只删「模型思考块」或只删「用户信息」，不删除轮次骨架。
 *
 * @param {Array<object>} events 完整事件数组（seq 稠密）
 * @param {{ kind: 'model' | 'user', turns?: number[], messageIds?: string[] }} options
 *   model：按 turns 删每轮的模型事件（assistant/message、tool/*、job/*、retry、translator），
 *          再删因此变空的 step/start+step/end 对并重排 step 号。
 *   user：按 messageIds（或 turns 里全部 human user/message）删真人用户消息，
 *         连带删掉对应的 inbox splice 与引用它的标题事件。
 * @returns {{ ok: true, events: object[], deletedSeqs: number[], kind: string }
 *          | { ok: false, code: string, reason: string }}
 */
export function planPartialDeletion(events, options) {
  const fail = (code, reason) => ({ ok: false, code, reason })
  const kind = options?.kind
  if (kind !== 'model' && kind !== 'user') return fail('BAD_KIND', `未知删除类型 ${JSON.stringify(kind)}`)

  for (let index = 0; index < events.length; index++) {
    if (events[index]?.seq !== index) return fail('NOT_DENSE', `第 ${index} 条事件的 seq 是 ${events[index]?.seq}，日志不稠密`)
  }
  const { regions, problem } = turnRegions(events)
  if (problem !== null) return fail('NOT_IDLE', problem)
  const known = new Map(regions.map(region => [region.turn, region]))
  const deleted = new Set()

  if (kind === 'model') {
    // 模型块是按轮删的：没有轮次就无从下手（保留提问的删法会把轮次删空）
    if (regions.length === 0) return fail('NO_TURN', '这份日志里没有任何轮次')
    const wantedSet = new Set((options.turns ?? []).map(Number))
    // 也支持按消息 id 定位：助手最终回复的 id 属于哪一轮，就删哪一轮的模型块
    for (const id of options.messageIds ?? []) {
      for (const event of events) {
        let mid
        if (event.type === 'user/message') mid = event.data?.id
        else if (event.type === 'assistant/message' || event.type === 'tool/result') mid = event.data?.message?.id
        if (mid === undefined || mid !== id) continue
        const region = regions.find(candidate => event.seq >= candidate.start && event.seq <= candidate.end)
        if (region !== undefined) wantedSet.add(region.turn)
      }
    }
    const wanted = [...wantedSet].sort((a, b) => a - b)
    if (wanted.length === 0) return fail('EMPTY', '没有指定要删除的轮次')
    for (const turn of wanted) {
      if (!Number.isInteger(turn) || turn < 1) return fail('BAD_TURN', `轮次号必须是正整数，收到 ${JSON.stringify(turn)}`)
      if (!known.has(turn)) return fail('NO_SUCH_TURN', `没有第 ${turn} 轮（现有 1..${regions.length}）`)
    }

    for (const turn of wanted) {
      const region = known.get(turn)
      for (let seq = region.start; seq <= region.end; seq++) {
        if (MODEL_BLOCK_TYPES.has(events[seq].type)) deleted.add(seq)
      }
      // 清掉因此变空的 step（轮内除 step 边界外没有幸存事件）
      let stepStart = -1
      for (let seq = region.start; seq <= region.end; seq++) {
        if (events[seq].type === 'step/start') stepStart = seq
        else if (events[seq].type === 'step/end' && stepStart >= 0) {
          let hasContent = false
          for (let probe = stepStart + 1; probe < seq; probe++) {
            if (deleted.has(probe)) continue
            const type = events[probe].type
            if (type !== 'step/start' && type !== 'step/end') { hasContent = true; break }
          }
          if (!hasContent) { deleted.add(stepStart); deleted.add(seq) }
          stepStart = -1
        }
      }
    }
    if (deleted.size === 0) return fail('NOTHING', '这些轮次里没有模型思考块可删')
  } else {
    // user：支持按 messageId 精准删，或按 turns 删其中的全部真人消息
    const ids = new Set((options.messageIds ?? []).map(String))
    if (ids.size === 0) {
      if (regions.length === 0) return fail('NO_TURN', '这份日志里没有任何轮次')
      const wanted = [...new Set((options.turns ?? []).map(Number))].sort((a, b) => a - b)
      for (const turn of wanted) {
        if (!Number.isInteger(turn) || turn < 1) return fail('BAD_TURN', `轮次号必须是正整数，收到 ${JSON.stringify(turn)}`)
        if (!known.has(turn)) return fail('NO_SUCH_TURN', `没有第 ${turn} 轮（现有 1..${regions.length}）`)
        const region = known.get(turn)
        for (let seq = region.start; seq <= region.end; seq++) {
          const event = events[seq]
          if (event.type === 'user/message' && event.data?.source?.kind === 'user' && typeof event.data?.id === 'string') {
            ids.add(event.data.id)
          }
        }
      }
      if (ids.size === 0) return fail('NO_USER_MESSAGE', '这些轮次里没有真人用户消息')
    }
    let found = 0
    for (const event of events) {
      if (event.type !== 'user/message' || event.data?.source?.kind !== 'user') continue
      if (typeof event.data?.id === 'string' && ids.has(event.data.id)) {
        deleted.add(event.seq)
        found += 1
      }
    }
    if (found === 0) return fail('NO_USER_MESSAGE', '找不到要删除的用户消息')

    // 对应的 inbox 插入/移除记录必须一起删，否则重放会残留未消费消息
    const { records } = foldInbox(events)
    for (const record of records) {
      const touchesInserted = record.insertedIds.some(id => ids.has(id))
      const touchesRemoved = record.removedIds.some(id => ids.has(id))
      if (!touchesInserted && !touchesRemoved) continue
      const otherInserted = record.insertedIds.filter(id => !ids.has(id))
      const otherRemoved = record.removedIds.filter(id => !ids.has(id))
      if (otherInserted.length > 0 || otherRemoved.length > 0) {
        return fail(
          'INBOX_MIXED',
          `第 ${record.seq} 条 inbox 记录同时牵涉其他消息（插入 ${otherInserted.length}，移除 ${otherRemoved.length}），不支持部分改写`,
        )
      }
      deleted.add(record.seq)
    }
  }

  // 标题引用被删消息 → 整条标题级联
  for (const event of events) {
    if (!TITLE_TYPES.has(event.type)) continue
    const seqs = event.data?.messageSeqs
    if (Array.isArray(seqs) && seqs.some(seq => deleted.has(seq))) deleted.add(event.seq)
  }

  // translator 配对：请求或结果任一被删，成对的一起删
  cascadeTranslatorPairs(events, deleted)
  const pruneSeqs = reconcileAuxiliary(events, deleted, false)

  // delivery 确认标记：throughSeq 之前全被删光就没意义了，整条丢掉
  for (;;) {
    const survivors = []
    for (let seq = 0; seq < events.length; seq++) if (!deleted.has(seq)) survivors.push(seq)
    const remap = new Map(survivors.map((oldSeq, newSeq) => [oldSeq, newSeq]))
    const dead = []
    for (const seq of survivors) {
      const event = events[seq]
      if (event.type !== 'session-log-deepseek/delivery-accepted') continue
      if (typeof event.data?.throughSeq !== 'number') continue
      let mapped = -1
      for (let probe = Math.min(event.data.throughSeq, events.length - 1); probe >= 0; probe--) {
        if (deleted.has(probe)) continue
        if (remap.get(probe) !== undefined) { mapped = remap.get(probe); break }
      }
      if (mapped < 0) dead.push(seq)
    }
    if (dead.length === 0) break
    for (const seq of dead) deleted.add(seq)
  }

  const survivors = []
  for (let seq = 0; seq < events.length; seq++) if (!deleted.has(seq)) survivors.push(seq)
  const remap = new Map(survivors.map((oldSeq, newSeq) => [oldSeq, newSeq]))
  // 轮次不删，turn 编号保持原样
  const turnMap = new Map()
  for (const region of regions) turnMap.set(region.turn, region.turn)

  const out = []
  for (const oldSeq of survivors) {
    const result = remapEvent(events[oldSeq], { remap, turnMap, deleted, events, oldSeq, pruneSeqs })
    if (result.ok !== true) return result
    out.push(result.event)
  }
  for (let index = 0; index < out.length; index++) out[index].seq = index
  renumberSteps(out)

  const check = selfCheck(out)
  if (check !== null) return fail('SELF_CHECK', check)

  return { ok: true, events: out, deletedSeqs: [...deleted].sort((a, b) => a - b), kind }
}

/** 单条事件的引用重映射。返回 { ok:true, event } 或 { ok:false, ... }。 */
function remapEvent(event, context) {
  const { remap, turnMap, deleted, events, oldSeq } = context
  const pruned = context.pruneSeqs?.has(oldSeq) === true
  const fail = reason => ({ ok: false, code: 'DANGLING_REF', reason: `第 ${oldSeq} 条 ${event.type}：${reason}` })
  const mapSeq = (value, field) => {
    if (!Number.isInteger(value)) return { bad: `${field} 不是整数（${JSON.stringify(value)}）` }
    if (deleted.has(value)) return { bad: `${field} 指向已被删除的第 ${value} 条` }
    const mapped = remap.get(value)
    if (mapped === undefined) return { bad: `${field} 指向不存在的第 ${value} 条` }
    return { value: mapped }
  }

  const next = { ...event }

  if (Array.isArray(event.sourceEventSeqs)) {
    const mapped = []
    const list = pruned ? event.sourceEventSeqs.filter(value => !deleted.has(value)) : event.sourceEventSeqs
    for (const value of list) {
      const result = mapSeq(value, 'sourceEventSeqs')
      if (result.bad !== undefined) return fail(result.bad)
      mapped.push(result.value)
    }
    next.sourceEventSeqs = mapped
  }

  if (event.surfaceOp !== undefined && event.surfaceOp !== 'append') {
    const operation = { ...event.surfaceOp }
    for (const field of ['startSeq', 'endSeq']) {
      if (operation[field] === undefined) continue
      const result = mapSeq(operation[field], `surfaceOp.${field}`)
      if (result.bad !== undefined) return fail(result.bad)
      operation[field] = result.value
    }
    next.surfaceOp = operation
  }

  const data = { ...(event.data ?? {}) }
  let touched = false

  const single = (field) => {
    if (data[field] === undefined) return null
    const result = mapSeq(data[field], `data.${field}`)
    return result
  }

  for (const field of ['sourceEventSeq', 'headerSeq']) {
    if (data[field] === undefined) continue
    const result = single(field)
    if (result.bad !== undefined) return fail(result.bad)
    data[field] = result.value
    touched = true
  }

  for (const field of ['messageSeqs', 'shadowedSeqs']) {
    if (!Array.isArray(data[field])) continue
    const mapped = []
    const list = (pruned && field === 'shadowedSeqs') ? data[field].filter(value => !deleted.has(value)) : data[field]
    for (const value of list) {
      const result = mapSeq(value, `data.${field}`)
      if (result.bad !== undefined) return fail(result.bad)
      mapped.push(result.value)
    }
    data[field] = mapped
    touched = true
  }

  if (pruned && data.shadowedRange !== undefined && Array.isArray(data.shadowedSeqs) && data.shadowedSeqs.length > 0) {
    data.shadowedRange = { start: data.shadowedSeqs[0], end: data.shadowedSeqs[data.shadowedSeqs.length - 1] }
    touched = true
  } else if (data.shadowedRange !== undefined && typeof data.shadowedRange === 'object') {
    const range = { ...data.shadowedRange }
    for (const field of ['start', 'end']) {
      if (range[field] === undefined) continue
      const result = mapSeq(range[field], `data.shadowedRange.${field}`)
      if (result.bad !== undefined) return fail(result.bad)
      range[field] = result.value
    }
    data.shadowedRange = range
    touched = true
  }

  if (Array.isArray(data.targets)) {
    data.targets = data.targets.map(target => {
      if (target === null || typeof target !== 'object' || target.seq === undefined) return target
      const result = mapSeq(target.seq, 'data.targets[].seq')
      if (result.bad !== undefined) return { __bad: result.bad }
      return { ...target, seq: result.value }
    })
    const broken = data.targets.find(target => target?.__bad !== undefined)
    if (broken !== undefined) return fail(broken.__bad)
    data.targets = data.targets.map(({ __bad, ...rest }) => rest)
    touched = true
  }

  if (data.requestSeq !== undefined) {
    const result = mapSeq(data.requestSeq, 'data.requestSeq')
    if (result.bad !== undefined) return fail(result.bad)
    data.requestSeq = result.value
    touched = true
  }

  // throughSeq 是「已确认到第几条」，语义上是最后一个可见事件的位置，不是指针。
  // 指向被删事件时退到它之前最近的幸存事件，见 planTurnDeletion 第 ④ 步。
  if (data.throughSeq !== undefined) {
    let mapped = -1
    for (let seq = Math.min(data.throughSeq, events.length - 1); seq >= 0; seq--) {
      if (deleted.has(seq)) continue
      const value = remap.get(seq)
      if (value !== undefined) { mapped = value; break }
    }
    // mapped < 0 的情况已在第 ④ 步整条删除，走不到这里
    if (mapped < 0) return fail('throughSeq 前面没有任何幸存事件')
    data.throughSeq = mapped
    touched = true
  }

  if (typeof data.turn === 'number') {
    const mapped = turnMap.get(data.turn)
    if (mapped === undefined) {
      if (event.type === 'tool/result') {
        // 后台任务晚到的 tool/result：发起轮被删，归入它当前所在的幸存轮
        const enclosing = turnRegionAt(events, deleted, oldSeq)
        const fallback = enclosing !== null ? turnMap.get(enclosing) : undefined
        if (fallback === undefined) return fail(`data.turn=${data.turn} 找不到对应的幸存轮次`)
        data.turn = fallback
      } else if (event.type.startsWith('compaction/')) {
        data.turn = null
      } else {
        return fail(`data.turn=${data.turn} 找不到对应的幸存轮次`)
      }
    } else {
      data.turn = mapped
    }
    touched = true
  }

  if (touched) next.data = data

  return { ok: true, event: next }
}

/**
 * 按稳定的 seq（而不是易重排的轮次号）把目标定位到当前日志的真实轮次号。
 * @param {Array<object>} events 完整日志（seq 稠密）
 * @param {number[]} seqs 目标事件 seq
 * @param {{ exactStart?: boolean }} options exactStart=true 时 seq 必须正好是 turn/start 的 seq
 * @returns {{ ok: true, turns: number[] } | { ok: false, code: string, reason: string }}
 */
export function turnsAtSeqs(events, seqs, options = {}) {
  const { regions, problem } = turnRegions(events)
  if (problem !== null) return { ok: false, code: 'NOT_IDLE', reason: problem }
  const found = new Set()
  for (const raw of Array.isArray(seqs) ? seqs : []) {
    const seq = Number(raw)
    if (!Number.isInteger(seq) || seq < 0 || seq >= events.length) {
      return { ok: false, code: 'STALE_TARGET', reason: `目标位置 seq=${String(raw)} 已不存在（请刷新后重试）` }
    }
    const region = options.exactStart === true
      ? regions.find(candidate => candidate.start === seq)
      : regions.find(candidate => seq >= candidate.start && seq <= candidate.end)
    if (region === undefined) {
      return { ok: false, code: 'STALE_TARGET', reason: `目标轮次已不存在或位置已变动（seq=${seq}），请刷新后重试` }
    }
    found.add(region.turn)
  }
  if (found.size === 0) return { ok: false, code: 'EMPTY', reason: '没有指定要删除的轮次' }
  return { ok: true, turns: [...found].sort((a, b) => a - b) }
}

/** 模拟幸存事件的 surface 折叠，判断删后是否为空 surface 或仍有受保护头。 */
function survivingSurfaceHead(events, deleted) {
  const surfaces = []
  let head = -1
  for (const event of events) {
    if (deleted.has(event.seq) || !SURFACE_TYPES.has(event.type)) continue
    const isSystem = event.type === 'system/message'
    const op = event.surfaceOp ?? 'append'
    if (op === 'append') {
      if (isSystem && surfaces.length === 0) head = event.seq
      surfaces.push(event.seq)
      continue
    }
    const start = surfaces.indexOf(op.startSeq)
    const end = surfaces.indexOf(op.endSeq)
    if (start < 0 || end < start) continue
    const removed = surfaces.slice(start, end + 1)
    if (head >= 0 && removed.includes(head) && isSystem && removed.length === 1) head = event.seq
    surfaces.splice(start, removed.length, event.seq)
  }
  return { safe: surfaces.length === 0 || head >= 0, head, length: surfaces.length }
}

/** oldSeq 在幸存事件里所属的轮次号（没有则 null）。 */
function turnRegionAt(events, deleted, oldSeq) {
  let current = null
  for (let i = 0; i <= oldSeq; i++) {
    const e = events[i]
    if (deleted.has(e.seq)) continue
    if (e.type === 'turn/start') current = e.data?.turn
    else if (e.type === 'turn/end') current = null
  }
  return current
}

/** 协调压缩相关记录；返回 true 表示本轮新增删除了事件。 */
function reconcileCompactionUnits(events, deleted, pruneSeqs) {
  let changed = false
  const groups = []
  const open = new Map()
  for (const event of events) {
    if (event.type === 'compaction/start' && typeof event.data?.compactionId === 'string') {
      open.set(event.data.compactionId, { items: new Set([event.seq]), summaries: [], checkpoints: [] })
    } else if (event.type === 'compaction/summary' || event.type === 'compaction/prune') {
      const g = typeof event.data?.compactionId === 'string' ? open.get(event.data.compactionId) : undefined
      if (g) { g.items.add(event.seq); g.summaries.push(event) }
    } else if (event.type === 'user/message' && event.data?.source?.kind === 'compact-checkpoint') {
      const g = typeof event.data?.source?.compactionId === 'string' ? open.get(event.data.source.compactionId) : undefined
      if (g) { g.items.add(event.seq); g.checkpoints.push(event) }
    } else if (event.type === 'compaction/end' && typeof event.data?.compactionId === 'string') {
      const g = open.get(event.data.compactionId)
      if (g) { g.items.add(event.seq); groups.push(g); open.delete(event.data.compactionId) }
    }
  }

  const groupedSummaries = new Set()
  const groupedCheckpoints = new Set()
  for (const g of groups) {
    for (const s of g.summaries) groupedSummaries.add(s.seq)
    for (const c of g.checkpoints) groupedCheckpoints.add(c.seq)
  }

  const canKeepCheckpoint = (c) => {
    const op = c.surfaceOp
    if (op && typeof op === 'object' && (deleted.has(op.startSeq) || deleted.has(op.endSeq))) return false
    return (c.sourceEventSeqs ?? []).some(v => !deleted.has(v))
  }

  const reconcileUnit = (items, summaries, checkpoints) => {
    let touches = false
    for (const seq of items) if (deleted.has(seq)) touches = true
    for (const s of summaries) {
      if (Array.isArray(s.data?.shadowedSeqs) && s.data.shadowedSeqs.some(v => deleted.has(v))) touches = true
    }
    for (const c of checkpoints) {
      if ((c.sourceEventSeqs ?? []).some(v => deleted.has(v))) touches = true
    }
    if (!touches) return

    let canPrune = true
    for (const seq of items) if (deleted.has(seq)) canPrune = false
    for (const s of summaries) {
      if (Array.isArray(s.data?.shadowedSeqs) && s.data.shadowedSeqs.filter(v => !deleted.has(v)).length === 0) canPrune = false
    }
    for (const c of checkpoints) {
      if (!canKeepCheckpoint(c)) canPrune = false
    }

    if (canPrune) {
      for (const seq of items) pruneSeqs.add(seq)
    } else {
      for (const seq of items) {
        if (!deleted.has(seq)) { deleted.add(seq); changed = true }
      }
    }
  }

  for (const g of groups) reconcileUnit(g.items, g.summaries, g.checkpoints)

  for (const event of events) {
    if (deleted.has(event.seq)) continue
    if (event.type === 'compaction/summary' || event.type === 'compaction/prune') {
      if (groupedSummaries.has(event.seq) || !Array.isArray(event.data?.shadowedSeqs)) continue
      if (!event.data.shadowedSeqs.some(v => deleted.has(v))) continue
      const live = event.data.shadowedSeqs.filter(v => !deleted.has(v))
      if (live.length > 0) pruneSeqs.add(event.seq)
      else { deleted.add(event.seq); changed = true }
    } else if (event.type === 'user/message' && event.data?.source?.kind === 'compact-checkpoint' && !groupedCheckpoints.has(event.seq)) {
      const srcs = event.sourceEventSeqs ?? []
      if (!srcs.some(v => deleted.has(v))) continue
      if (canKeepCheckpoint(event)) pruneSeqs.add(event.seq)
      else { deleted.add(event.seq); changed = true }
    }
  }
  return changed
}

/**
 * 协调压缩记录、失配的重试标记和归属已删轮的 workspace/changes，循环到不动点。
 * @returns {Set<number>} pruneSeqs：重映射时允许剔除已删引用的 seq 集合
 */
function reconcileAuxiliary(events, deleted, checkTurnRefs) {
  const pruneSeqs = new Set()
  for (;;) {
    let changed = reconcileCompactionUnits(events, deleted, pruneSeqs)

    if (checkTurnRefs) {
      const aliveTurns = new Set()
      for (const event of events) if (!deleted.has(event.seq) && event.type === 'turn/start') aliveTurns.add(event.data?.turn)
      for (const event of events) {
        if (deleted.has(event.seq) || event.type !== 'workspace/changes') continue
        if (typeof event.data?.turn === 'number' && !aliveTurns.has(event.data.turn)) {
          deleted.add(event.seq)
          changed = true
        }
      }
    }

    let curTurn = null
    let curStep = null
    let nextStep = 1
    let provider
    const scheduledKeys = new Set()
    for (const event of events) {
      if (deleted.has(event.seq)) continue
      const d = event.data ?? {}
      if (event.type === 'turn/start') { curTurn = d.turn; curStep = null; nextStep = 1 }
      else if (event.type === 'step/start') { curStep = d.step; nextStep = d.step + 1 }
      else if (event.type === 'step/end') { curStep = null }
      else if (event.type === 'turn/end') { curTurn = null; curStep = null }
      else if (event.type === 'request/header') provider = d.header?.config?.provider
      else if (event.type === 'llm/retry') {
        const effStep = curStep ?? nextStep - 1
        if (curTurn === null || d.turn !== curTurn || d.step !== effStep || d.provider !== provider) {
          if (!deleted.has(event.seq)) { deleted.add(event.seq); changed = true }
        } else {
          scheduledKeys.add(JSON.stringify([d.retryId, d.retry]))
        }
      }
    }
    const seenStarts = new Set()
    for (const event of events) {
      if (deleted.has(event.seq) || event.type !== 'llm/retry-started') continue
      const d = event.data ?? {}
      const key = JSON.stringify([d.retryId, d.retry])
      if (!scheduledKeys.has(key) || seenStarts.has(key)) {
        deleted.add(event.seq)
        changed = true
      } else {
        seenStarts.add(key)
      }
    }

    if (!changed) return pruneSeqs
  }
}

/**
 * 无损修复「系统提示头之前出现孤儿 surface 消息」的结构畸形。
 *
 * 成因：旧版 keepPrompt 删含系统头的轮次时只留下 orphan user/message；下一轮新追加的
 * system/message 落在它后面，导致 surface 首节点不是受保护系统头。官方 format 校验器会
 * 报 "system/message requires a protected first surface head"，selfCheck 报
 * "前面没有受保护的系统头"。
 *
 * 做法：把落在首个受保护系统头之前的非 system surface 节点原样挪到该系统头之后（紧挨着它），
 * 一个事件都不删、一个字都不改；随后重排 seq、turn 号保持 1..M，并用与删除相同的 remapEvent
 * 重映射全部交叉引用；若重映射无法满足官方「引用必须指向更早事件」约束则拒绝，不写盘。
 *
 * @param {Array<object>} events 完整事件数组（seq 稠密）
 * @returns {{ ok: true, events: object[], turnMap: Map<number, number>, movedCount: number }
 *          | { ok: false, code: string, reason: string }}
 */
export function repairOrphanBeforeHead(events) {
  const fail = (code, reason) => ({ ok: false, code, reason })
  for (let i = 0; i < events.length; i++) {
    if (events[i]?.seq !== i) return fail('NOT_DENSE', `第 ${i} 条事件的 seq 是 ${events[i]?.seq}，日志不稠密`)
  }

  // 先定位首个 system/message 事件
  // 用 indexOf 找到「不在当前 surface 但在原始日志中排在系统头之前」的孤儿节点：
  // 更简单稳妥的方式：找首个系统头事件，凡 seq < headEvent.seq 且在当前 surface 重放里出现在它前面的非系统节点才需要移动。
  const headIdx = events.findIndex(e => e.type === 'system/message')
  if (headIdx < 0) return fail('NOT_NEEDED', '日志里没有 system/message，不属于本修复的范围')
  const headSeq = events[headIdx].seq

  // 精确模拟到 headIdx 时的 surface 顺序
  const surfaceBeforeHead = []
  for (let i = 0; i <= headIdx; i++) {
    const e = events[i]
    if (!SURFACE_TYPES.has(e.type)) continue
    const op = e.surfaceOp ?? 'append'
    if (op === 'append') surfaceBeforeHead.push(e.seq)
    else {
      const a = surfaceBeforeHead.indexOf(op.startSeq)
      const b = surfaceBeforeHead.indexOf(op.endSeq)
      if (a < 0 || b < a) return fail('UNREPAIRABLE', `第 ${e.seq} 条的替换区间不在当前 surface 上`)
      surfaceBeforeHead.splice(a, b - a + 1, e.seq)
    }
  }
  const hPos = surfaceBeforeHead.indexOf(headSeq)
  const moveSeqs = new Set(hPos > 0 ? surfaceBeforeHead.slice(0, hPos).filter(seq => {
    const ev = events[seq]
    return ev?.type !== 'system/message'
  }) : [])
  if (moveSeqs.size === 0) return fail('NOT_NEEDED', '系统提示头顺序正常，无需修复')

  // 原相对顺序：把需要移动的节点从原位置取出，紧插到 head 事件之后
  const moving = []
  const rest = []
  for (let i = 0; i < events.length; i++) {
    if (i < headIdx && moveSeqs.has(events[i].seq)) moving.push(events[i])
    else rest.push(events[i])
  }
  const restHeadIdx = rest.findIndex(e => e.seq === headSeq)
  const reordered = [...rest.slice(0, restHeadIdx + 1), ...moving, ...rest.slice(restHeadIdx + 1)]
  const remap = new Map(reordered.map((e, i) => [e.seq, i]))

  // turn 号按 turn/start 顺序重排成 1..M（与原编号一致）
  const turnMap = new Map()
  let nextTurn = 1
  for (const e of reordered) {
    if (e.type === 'turn/start') { turnMap.set(e.data?.turn, nextTurn); nextTurn += 1 }
  }
  const deleted = new Set() // 无损修复不删除任何事件

  const out = []
  for (const old of reordered) {
    const oldSeq = old.seq
    const result = remapEvent(old, { remap, turnMap, deleted, events, oldSeq })
    if (result.ok !== true) return fail('UNREPAIRABLE', `引用重映射失败（${result.reason}），为保证安全未写盘`)
    out.push(result.event)
  }
  for (let i = 0; i < out.length; i++) out[i].seq = i

  const check = selfCheck(out)
  if (check !== null) return fail('SELF_CHECK', check)
  return { ok: true, events: out, turnMap, movedCount: moving.length }
}

/** 删完自检：不通过就不要写盘。 */
export function selfCheck(events) {
  const problem = value => `自检失败：${value}`
  for (let index = 0; index < events.length; index++) {
    if (events[index]?.seq !== index) return problem(`第 ${index} 条 seq 不是 ${index}`)
  }

  const { regions, problem: turnProblem } = turnRegions(events)
  if (turnProblem !== null) return problem(turnProblem)
  for (let index = 0; index < regions.length; index++) {
    if (regions[index].turn !== index + 1) return problem(`turn 编号不是 1..${regions.length}`)
  }

  // 轮内 step：step/start 与 step/end 必须成对、编号从 1 连续；
  // 带 step 字段的事件必须落在当前打开的那个 step 上。
  for (const region of regions) {
    let openStep = null
    let nextStep = 1
    for (let seq = region.start; seq <= region.end; seq++) {
      const event = events[seq]
      const data = event.data
      if (event.type === 'step/start') {
        if (openStep !== null) return problem(`第 ${seq} 条的 step/start 在 step ${openStep} 还没结束时又开了一个`)
        if (typeof data?.step !== 'number' || data.step !== nextStep) {
          return problem(`第 ${seq} 条的 step/start 编号是 ${JSON.stringify(data?.step)}，应为 ${nextStep}`)
        }
        if (data.turn !== region.turn) return problem(`第 ${seq} 条的 step/start turn=${JSON.stringify(data?.turn)}，应为 ${region.turn}`)
        openStep = data.step
      } else if (event.type === 'step/end') {
        if (openStep === null) return problem(`第 ${seq} 条的 step/end 没有对应的 step/start`)
        if (data?.turn !== region.turn || data?.step !== openStep) {
          return problem(`第 ${seq} 条的 step/end 与打开的 turn ${region.turn} / step ${openStep} 不匹配`)
        }
        openStep = null
        nextStep += 1
      } else if (event.type !== 'turn/start' && event.type !== 'turn/end' && data !== undefined && data !== null) {
        // 与官方 Relationships 对齐：普通 append 的 system/developer/assistant/tool 消息要求匹配 open step；
        // 替换型裁剪 tool/result（surfaceOp replace）只要求落在打开的轮内，其 turn/step 是原事件坐标。
        const mustMatchOpenStep = event.type === 'system/message'
          || event.type === 'developer/message'
          || event.type === 'assistant/attempt'
          || event.type === 'assistant/message'
          || event.type === 'tool/call'
          || (event.type === 'tool/result' && event.surfaceOp === 'append')
        if (mustMatchOpenStep && (openStep === null || data.step !== openStep || data.turn !== region.turn)) {
          return problem(`第 ${seq} 条 ${event.type} 的 turn/step 与当前打开的 step 不匹配`)
        }
      }
    }
    if (openStep !== null) return problem(`turn ${region.turn} 结束时 step ${openStep} 还没关闭`)
  }

  // 每条引用都必须指向更早的真实事件
  for (const event of events) {
    const refs = []
    if (Array.isArray(event.sourceEventSeqs)) for (const value of event.sourceEventSeqs) refs.push(['sourceEventSeqs', value])
    if (event.surfaceOp !== undefined && event.surfaceOp !== 'append') {
      if (event.surfaceOp.startSeq !== undefined) refs.push(['surfaceOp.startSeq', event.surfaceOp.startSeq])
      if (event.surfaceOp.endSeq !== undefined) refs.push(['surfaceOp.endSeq', event.surfaceOp.endSeq])
    }
    for (const field of ['sourceEventSeq', 'headerSeq', 'requestSeq', 'throughSeq']) {
      if (typeof event.data?.[field] === 'number') refs.push([`data.${field}`, event.data[field]])
    }
    for (const field of ['messageSeqs', 'shadowedSeqs']) {
      if (Array.isArray(event.data?.[field])) for (const value of event.data[field]) refs.push([`data.${field}`, value])
    }
    for (const [field, value] of refs) {
      if (!Number.isInteger(value) || value < 0 || value >= event.seq) {
        return problem(`第 ${event.seq} 条 ${event.type} 的 ${field}=${JSON.stringify(value)} 没有指向更早的事件`)
      }
    }
  }

  // 保护头：第一个 surface 是 system/message 时它成为保护头；
  // 之后再追加 system/message，必须已经有保护头撑着。
  let protectedHead = -1
  const surfaces = []
  for (const event of events) {
    if (!SURFACE_TYPES.has(event.type)) continue
    const isSystem = event.type === 'system/message'
    const operation = event.surfaceOp ?? 'append'
    if (operation === 'append') {
      if (isSystem && surfaces.length === 0) protectedHead = event.seq
      else if (isSystem && protectedHead < 0) return problem(`第 ${event.seq} 条的 system/message 前面没有受保护的系统头`)
      surfaces.push(event.seq)
      continue
    }
    const start = surfaces.indexOf(operation.startSeq)
    const end = surfaces.indexOf(operation.endSeq)
    if (start < 0 || end < start) return problem(`第 ${event.seq} 条的替换区间不在当前 surface 上`)
    const removed = surfaces.slice(start, end + 1)
    const sources = event.sourceEventSeqs ?? []
    if (removed.some(seq => !sources.includes(seq))) return problem(`第 ${event.seq} 条的 sourceEventSeqs 漏掉了被覆盖的节点`)
    if (protectedHead >= 0 && removed.includes(protectedHead)) {
      if (event.type !== 'system/message' || removed.length !== 1) return problem('替换操作压掉了受保护的系统头')
      protectedHead = event.seq
    }
    surfaces.splice(start, removed.length, event.seq)
  }
  // 整份日志一个 surface 都没有时无需保护头；有 surface 却没保护头，说明原本就没有
  // system/message 头（DSH 允许这种会话），只要后续没有孤立的 system/message 即可。

  // 标题引用必须是更早的、真实存在的消息
  for (const event of events) {
    if (!TITLE_TYPES.has(event.type)) continue
    const seqs = event.data?.messageSeqs
    if (!Array.isArray(seqs)) return problem(`第 ${event.seq} 条的标题缺少 messageSeqs`)
    const unique = new Set(seqs)
    if (unique.size !== seqs.length) return problem(`第 ${event.seq} 条的 messageSeqs 有重复`)
    for (const seq of seqs) {
      if (!Number.isInteger(seq) || seq < 0 || seq >= event.seq) return problem(`第 ${event.seq} 条的 messageSeqs 指向了 ${seq}`)
      const target = events[seq]
      if (target?.type !== 'user/message' || target.data?.source?.kind !== 'user') {
        return problem(`第 ${event.seq} 条的 messageSeqs 指向的第 ${seq} 条不是真人消息`)
      }
    }
  }

  // delivery 确认标记：throughSeq 必须早于标记自己
  for (const event of events) {
    if (event.type !== 'session-log-deepseek/delivery-accepted') continue
    if (!(event.data.throughSeq < event.seq)) return problem(`第 ${event.seq} 条的 throughSeq 不小于自身`)
  }

  // 请求边界：llm/retry 的 provider 必须等于最近一条 request/header 的 provider。
  // 删除带 request/header 的轮次后，后续重试事件可能失去它依赖的 provider，
  // 这里提前拦下来，避免写出打不开的日志。
  let provider
  for (const event of events) {
    if (event.type === 'request/header') {
      provider = event.data?.header?.config?.provider
    } else if (event.type === 'llm/retry') {
      if (event.data?.provider !== provider) {
        return problem(`第 ${event.seq} 条 llm/retry 的 provider=${JSON.stringify(event.data?.provider)} 与最近的 request/header（${JSON.stringify(provider)}）不匹配`)
      }
    }
  }

  return null
}

// ---------- 落盘 ----------

/**
 * 用新事件重建整份日志文件：解码 → 替换事件行 → 复验 → 原子替换。
 *
 * @param {string} file 会话日志路径
 * @param {object[]} nextEvents 重排好的事件（seq 已稠密）
 * @param {{ keepBackup?: string, expectBefore?: number }} options
 *   `expectBefore` 给出改写前磁盘上应有的条数；对不上就拒绝写，
 *   避免内存与磁盘不同步时把磁盘上多出来的事件静默抹掉。
 * @returns {{ ok: true, bytes: number, header: object } | { ok: false, reason: string }}
 */
export function rewriteLogFile(file, nextEvents, options = {}) {
  let frames
  let header
  try {
    frames = decodeFrames(file)
    if (frames[0]?.rows.length !== 1) return { ok: false, reason: '首帧不是恰好一行 header' }
    header = JSON.parse(frames[0].rows[0])
  } catch (error) {
    return { ok: false, reason: `读取失败: ${String(error?.message ?? error)}` }
  }

  const onDisk = frames.slice(1).reduce((count, frame) => count + frame.rows.filter(row => row !== '').length, 0)
  if (typeof options.expectBefore === 'number' && onDisk !== options.expectBefore) {
    return {
      ok: false,
      reason: `磁盘上有 ${onDisk} 条事件，内存里是 ${options.expectBefore} 条，两边不一致；先刷新会话再来`,
    }
  }

  const lines = nextEvents.map(event => JSON.stringify(event))
  let bytes
  try {
    bytes = encodeFrames(frames, lines)
  } catch (error) {
    return { ok: false, reason: `编码失败: ${String(error?.message ?? error)}` }
  }

  const dir = path.dirname(file)
  const tmp = path.join(dir, `.ctx-editor-${process.pid}-${Date.now()}.tmp`)
  try {
    fs.writeFileSync(tmp, bytes)

    // 复验：解出来必须和预期逐条一致
    const check = decodeFrames(tmp)
    if (check[0].rows.length !== 1) throw new Error('复验：首帧行数不是 1')
    if (check[0].rows[0] !== frames[0].rows[0]) throw new Error('复验：header 变了')
    const got = check.slice(1).flatMap(frame => frame.rows).filter(row => row !== '')
    if (got.length !== lines.length) throw new Error(`复验：事件数不一致（${got.length} vs ${lines.length}）`)
    for (let index = 0; index < lines.length; index++) {
      if (got[index] !== lines[index]) throw new Error(`复验：第 ${index} 条不一致`)
    }

    if (typeof options.keepBackup === 'string' && options.keepBackup !== '') {
      fs.mkdirSync(path.dirname(options.keepBackup), { recursive: true })
      fs.copyFileSync(file, options.keepBackup)
    }

    fs.renameSync(tmp, file)
    return { ok: true, bytes: bytes.length, header }
  } catch (error) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp) } catch { /* 忽略 */ }
    return { ok: false, reason: String(error?.message ?? error) }
  }
}
