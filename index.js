/** 上下文编辑器 — Host 半。
 *
 * 三条通道一起推：
 *   ① 内存：直接重写 session.log[seq] 的内容块，模型立刻看到新内容
 *   ② 磁盘：原子替换会话日志文件里的那一行（seq 不变、事件数不变、类型不变）
 *   ③ 界面：返回 disk 状态，前端提示刷新后即可看到新内容
 *
 * 「隐藏」用规则文件 + deriveMessages 出口过滤实现；空消息会被 provider
 * 拒绝，所以隐藏不能靠改内容实现。
 *
 * 「删除轮次」是唯一会改变事件总数的操作。它把日志在磁盘上重排成新的稠密
 * seq，然后同步内存、派生缓存、表面投影、各服务缓存和持久化句柄。
 * 具体变换见 ./delete.js，这里只负责把它接到运行时上。
 *
 * 编辑/隐藏的铁律：绝不新增事件、绝不改 seq、绝不改事件类型。
 *
 * 补丁必须跟着 Session 实例走，而 Session 是懒加载、每次打开都新建的。
 * 所以挂载分三路：startup 扫描、session/created 监听、每次 API 调用前 sweep。
 *
 * @module @local/ctx-editor
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { ZSTD_MAGIC, planTurnDeletion, planPurgeDeletion, planPartialDeletion, planKeepPromptDeletion, turnRegions, protectedHeadOf, rewriteLogFile, sessionIsEmpty } from './delete.js'

/** session -> Map<messageId, rule>，rule = { kind:'hide' } | { kind:'edit', content } */
const rulesBySession = new WeakMap()

/** 已打补丁的 session 实例 */
const patched = new WeakSet()

// ---------- 规则文件 ----------

function storeDir() {
  const home = process.env.DSH_HOME && process.env.DSH_HOME.trim() !== ''
    ? process.env.DSH_HOME
    : path.join(os.homedir(), '.dsh')
  return path.join(home, 'ctx-editor', 'rules')
}

function storePath(sessionId) {
  return path.join(storeDir(), `${String(sessionId).replace(/[^\w.-]/g, '_')}.json`)
}

function readRules(sessionId) {
  const table = new Map()
  try {
    const parsed = JSON.parse(fs.readFileSync(storePath(sessionId), 'utf8'))
    for (const entry of parsed?.rules ?? []) {
      if (typeof entry?.target !== 'string' || entry.target === '') continue
      if (entry.kind === 'hide') table.set(entry.target, { kind: 'hide' })
      else if (entry.kind === 'edit' && Array.isArray(entry.content)) {
        table.set(entry.target, { kind: 'edit', content: entry.content })
      }
    }
  } catch { /* 无文件即无规则 */ }
  return table
}

function writeRules(sessionId, table) {
  const dir = storeDir()
  fs.mkdirSync(dir, { recursive: true })
  const rules = [...table.entries()].map(([target, rule]) => (
    rule.kind === 'hide' ? { target, kind: 'hide' } : { target, kind: 'edit', content: rule.content }
  ))
  const payload = JSON.stringify({ version: 1, sessionId: String(sessionId), rules }, null, 2)
  const file = storePath(sessionId)
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmp, payload, 'utf8')
  fs.renameSync(tmp, file)
}

function tableOf(session) {
  let table = rulesBySession.get(session)
  if (table === undefined) {
    table = readRules(session.id)
    rulesBySession.set(session, table)
  }
  return table
}

// ---------- Session 内部缓存 ----------

/** 清掉派生缓存，让下一次 deriveMessages 从完整 surface 重新构建。 */
function resetDerivedCache(session) {
  try { if (Array.isArray(session.derived)) session.derived.length = 0 } catch { /* 只读忽略 */ }
  try { if (typeof session.derivedNodes === 'number') session.derivedNodes = 0 } catch { /* 只读忽略 */ }
  try { if (typeof session.derivedGeneration === 'number') session.derivedGeneration = -1 } catch { /* 只读忽略 */ }
  try { session.eventsSnapshot = undefined } catch { /* 只读忽略 */ }
  // DSH 0.3：Session 的事件读取（snapshotEvents/readEvents）走 session.data.events，
  // 与 session.log 是两个数组。改过日志内容后必须把 data 的快照缓存也清掉。
  try { if (session.data !== undefined) session.data.eventsSnapshot = undefined } catch { /* 只读忽略 */ }
}

// ---------- 运行时同步：让内存、缓存与磁盘一致 ----------

/** 把新事件灌进同一个数组，保持引用不变（SurfaceManager.log 指着它）。 */
function refillEvents(array, events) {
  array.length = 0
  for (const event of events) array.push(event)
  return array
}

/**
 * 重放表面投影的折叠状态。
 *
 * SurfaceManager 的 _state / _lastProcessedSeq 是增量推进的，删掉中间的事件
 * 之后必须整体归零重来，否则它会停在一个已经不存在的序号上。
 * log 数组本身不换引用，只换内容。
 */
function resetSurface(session) {
  const manager = session.surfaceManager
  if (manager === undefined || manager === null) return false
  try {
    const state = manager._state
    if (state !== undefined) {
      state.nodes = []
      state.replaceGeneration = 0
      state.contentGeneration = 0
      state.projectedMessages = new Map()
      state.projections = new Set()
    }
    manager._lastProcessedSeq = -1
    manager._pendingPlan = undefined
    return true
  } catch {
    return false
  }
}

/** 把一个注册表里按 view 缓存的格子清掉。 */
function clearCells(registry, view) {
  if (registry === undefined || registry === null) return 0
  const cells = registry.cells
  if (!(cells instanceof WeakMap)) return 0
  try {
    return cells.delete(view) ? 1 : 0
  } catch {
    return 0
  }
}

/**
 * 清掉所有按会话缓存的派生状态。
 * 删轮次之后，任何「已经算过一次」的缓存都可能还捏着旧序号，必须全部作废。
 */
function resetSessionCaches(ctx, session) {
  const done = []
  let view
  try { view = session.readonlyView() } catch { view = undefined }

  // ① sessionData 的 State 注册表
  try {
    const entries = ctx.get?.('sessionData')?.states?.entries
    if (entries instanceof Map && view !== undefined) {
      for (const entry of entries.values()) clearCells(entry, view)
      done.push('sessionData')
    }
  } catch { /* 忽略 */ }

  // ② sessionProjections 的视图注册表
  try {
    const viewCells = ctx.get?.('sessionProjections')?.viewCells
    if (viewCells instanceof Map && view !== undefined) {
      for (const entry of viewCells.values()) clearCells(entry, view)
      done.push('sessionProjections')
    }
  } catch { /* 忽略 */ }

  // ③ tokenMeter 按会话缓存的计价表
  try {
    const states = ctx.get?.('tokenMeter')?.states
    if (states instanceof WeakMap && states.delete(session)) done.push('tokenMeter')
  } catch { /* 忽略 */ }

  // ④ 投影检查点缓存：内存脏队列 + 存储表
  try {
    const cache = ctx.get?.('sessionProjectionCache')
    if (cache !== undefined && cache !== null) {
      cache.markClean?.(session)
      cache.dirty?.delete?.(session)
      done.push('sessionProjectionCache')
    }
  } catch { /* 忽略 */ }

  // ⑤ 持久化的冷读缓存
  try {
    const persistence = ctx.get?.('sessionPersistence')
    persistence?.coldLogMemo?.delete?.(session.id)
    if (persistence?.listedHeaders instanceof Map) persistence.listedHeaders.clear()
  } catch { /* 忽略 */ }

  // ⑥ 标题服务：正在生成的那次可能稍后追加一条引用被删消息的标题事件
  try {
    const work = ctx.get?.('sessionTitle')?.work
    if (work instanceof Map && work.has(session)) {
      const state = work.get(session)
      state?.active?.controller?.abort?.(new Error('会话轮次已被删除'))
      work.delete(session)
      done.push('sessionTitle')
    }
  } catch { /* 忽略 */ }

  return done
}

/**
 * 删除会话的持久化投影检查点。
 *
 * commitDeletion 走完了内存里的派生缓存清理，但磁盘上的 projcache 还存着
 * 删除前的 turnOutline / prompt / response 摘要；必须一起清掉，下一次
 * 真正的折叠会用删除后的日志重新生成这份检查点。
 */
async function dropProjectionCache(ctx, sessionId, logFile) {
  const notes = []
  try {
    const cache = ctx.get?.('sessionProjectionCache')
    if (cache?.table?.delete !== undefined) {
      await cache.table.delete(sessionId)
      notes.push('sessionProjectionCache.table')
    }
  } catch { notes.push('sessionProjectionCache.table:failed') }
  // 兜底：即使缓存服务不可用，也删掉盘上的那一份；下次会按新日志重建。
  // 路径跟着日志文件推导，避免测试副本（不同目录、同一 session id）误删
  // 真实会话的检查点。
  try {
    const segments = String(logFile ?? '').split(/[\\/]+/)
    const anchor = segments.lastIndexOf('sessions')
    if (anchor > 0) {
      const home = segments.slice(0, anchor).join(path.sep)
      const file = path.join(home, 'storages', 'session_projcache', 'sessions', `${String(sessionId)}.json`)
      if (fs.existsSync(file)) {
        fs.rmSync(file, { force: true })
        notes.push('sessionProjectionCache.file')
      }
    }
  } catch { notes.push('sessionProjectionCache.file:failed') }
  return notes
}

/** 找最后一个轮次号与最后一个 runtime-context / system 头的序号。 */
function boundariesOf(events) {
  let lastTurn = 0
  let runtimeContextSeq = null
  let systemHeadSeq = null
  for (const event of events) {
    if (event.type === 'turn/end' && typeof event.data?.turn === 'number') {
      if (event.data.turn > lastTurn) lastTurn = event.data.turn
    } else if (event.type === 'user/message' && event.data?.source?.kind === 'runtime-context') {
      runtimeContextSeq = event.seq
    } else if (event.type === 'system/message' && systemHeadSeq === null) {
      systemHeadSeq = event.seq
    }
  }
  return { lastTurn, runtimeContextSeq, systemHeadSeq }
}

/**
 * 把 live agent 的位置挪到新日志的边界上。
 * agent 是长驻对象，它的 phase / 请求缓存记着旧的轮次和表面代数；
 * 不修正的话下一轮会接着用一个已经不存在的轮次号。
 */
function syncAgent(ctx, session, events) {
  const notes = []
  let agent
  try { agent = ctx.get?.('agents')?.get?.(session.id) } catch { return notes }
  if (agent === undefined || agent === null) return notes

  const { lastTurn, runtimeContextSeq } = boundariesOf(events)
  const hasHeader = events.some(event => event.type === 'request/header')

  try {
    const phase = agent.phase
    if (phase?.kind === 'idle' && typeof phase.lastTurn === 'number') {
      phase.lastTurn = lastTurn
      notes.push('agent.phase')
    } else if (phase !== undefined && phase !== null && phase.kind !== 'idle') {
      notes.push('agent.busy')
    }
  } catch { /* 忽略 */ }

  // 表面代数归零后下一轮会自己重发 anchor；这里让它一定重新评估
  try {
    agent.requestSurfaceGeneration = -1
    notes.push('agent.requestSurfaceGeneration')
  } catch { /* 忽略 */ }

  // runtime-context 快照：删除后它指向的那条可能已经不存在了
  try {
    const retained = agent.runtimeContext?.retained
    if (retained !== undefined && retained !== null) {
      if (runtimeContextSeq === null) agent.runtimeContext.retained = null
      else agent.runtimeContext.retained = { ...retained, seq: runtimeContextSeq }
      notes.push('agent.runtimeContext')
    }
  } catch { /* 忽略 */ }

  // 请求头标记：删光所有 request/header 之后如果还留着 true，下一轮
  // prepareRequest 会去读 session.requestHeader()（undefined）并取
  // adapterDefaults，直接崩在 "Cannot read properties of undefined"。
  try {
    if (agent.requestHeaderLogged === true && !hasHeader) {
      agent.requestHeaderLogged = false
      notes.push('agent.requestHeaderLogged')
    }
  } catch { /* 忽略 */ }

  return notes
}

/**
 * 删光全部内容之后，把整个会话从运行时和磁盘上一并摘掉。
 *
 * DSH 没有公开的「删除会话」API，但 SessionStore 的 entry 上挂着它自己的
 * detach：调用后会从 store 移除并发出 `session/disposed`，于是 jsonl 写句柄、
 * 投影缓存、标题任务、前端列表（api-session/removed）这些监听者都按正常
 * 关闭流程走一遍。AgentRegistry 的 entry 同理（AgentRegistry.detachEntered
 * 会发 agent/disposed）。
 *
 * 这是尽力而为的一串清理；任何一步失败都不影响已经写成功的新日志。
 */
async function removeSessionData(ctx, session, file) {
  const notes = []
  const id = session.id

  // ① 运行中的 agent 绝不强拆
  try {
    const agent = ctx.get?.('agents')?.get?.(id)
    if (agent !== undefined && agent !== null && agent.status === 'running') {
      return { ok: false, reason: '会话仍在运行，稍后再删', notes }
    }
  } catch { /* 忽略 */ }

  // ② 关写句柄（写锁随之释放）
  try { await session.data?.close?.(); notes.push('data.close') } catch { /* 忽略 */ }

  // ③ 从 SessionStore 摘掉并发出 session/disposed。
  //    entry.detach() 是 store 自己的 detach（内部走 detachEntered）；
  //    session/disposed 会让持久化关写句柄、投影缓存回写、前端收到
  //    api-session/removed、标题任务中止……全部是正常关闭流程。
  let sessionDetached = false
  try {
    const sessions = ctx.get?.('sessions') ?? ctx.sessions
    const entry = sessions?.store instanceof Map ? sessions.store.get(id) : undefined
    // entry.detach() 绕过 enter() 的「announce 中/追加中」延迟保护，
    // 所以这两种情况下不用它，退回手动删表 + 通知前端。
    const canDetach = entry !== undefined && typeof entry.detach === 'function'
      && entry.announcement !== 'dispatching' && entry.appending !== true
    if (canDetach) {
      entry.detach()
      sessionDetached = true
      notes.push('session.detached')
    }
  } catch { /* 忽略 */ }
  if (!sessionDetached) {
    try {
      const sessions = ctx.get?.('sessions') ?? ctx.sessions
      if (sessions?.store instanceof Map) { sessions.store.delete(id); notes.push('sessions.store') }
      ctx.emit?.('api-session/removed', id)
      notes.push('api-session/removed')
    } catch { /* 忽略 */ }
  }

  // ④ 从 AgentRegistry 摘掉（发 agent/disposed）。必须先摘会话再摘 agent：
  //    dsh-api-session-controller 的 agent/disposed 监听会看会话还在不在，
  //    会话已摘就不会再发一条 api-session/added。
  try {
    const agents = ctx.get?.('agents')
    if (agents?.store instanceof Map) {
      const entry = agents.store.get(id)
      if (entry !== undefined && typeof agents.detachEntered === 'function') {
        agents.detachEntered(entry)
        notes.push('agent.detached')
      } else if (entry !== undefined) {
        agents.store.delete(id)
        notes.push('agents.store')
      }
    }
  } catch { /* 忽略 */ }

  // ⑤ 投影缓存：停脏定时器后删内存表 + 磁盘记录。
  //    session/disposed 的监听会同步排一个 put；这里排的 delete 在域写队列里
  //    排在它后面，最终状态就是「没有这条记录」。
  try {
    const cache = ctx.get?.('sessionProjectionCache')
    cache?.markClean?.(session)
    cache?.dirty?.delete?.(session)
    await cache?.table?.delete?.(id)
    notes.push('projectionCache')
  } catch { /* 忽略 */ }

  // ⑥ 删日志目录（日志 + 锁文件）
  let logDir = typeof file === 'string' && file !== '' ? path.dirname(file) : undefined
  if (logDir === undefined) {
    try {
      const snap = await ctx.get?.('sessionPersistence')?.stat?.(id)
      if (typeof snap?.location?.path === 'string') logDir = path.dirname(snap.location.path)
    } catch { /* 忽略 */ }
  }
  if (logDir !== undefined) {
    try {
      // 只删「以这个会话 id 命名」的会话目录；测试副本这类目录名不像会话目录，
      // 就只删日志文件本身，绝不递归删掉别人的父目录。
      const base = path.basename(logDir)
      if (base === id || base === `session-${id}`) {
        fs.rmSync(logDir, { recursive: true, force: true })
        notes.push('sessionDir')
      } else {
        fs.rmSync(file, { force: true })
        notes.push('logFile')
      }
    } catch { /* 忽略 */ }
  }

  // ⑦ 工作区：走公开写路径摘掉，再清 archive/pin 集合
  try {
    const registry = ctx.get?.('workspaceRegistry')
    for (const workspace of registry?.list?.() ?? []) {
      if (Array.isArray(workspace.sessionIds) && workspace.sessionIds.includes(id)) {
        await workspace.detachSession?.(id)
        notes.push('workspace.detach')
      }
    }
    await registry?.unarchiveSession?.(id)
    await registry?.unpinSession?.(id)
  } catch { /* 忽略 */ }

  // ⑧ 插件自己的规则文件与内存规则表
  try { fs.rmSync(storePath(id), { force: true }); rulesBySession.delete(session) } catch { /* 忽略 */ }

  return { ok: true, notes }
}

/**
 * 关闭旧写句柄并用新日志长度重开一个。
 *
 * 句柄里记着 cursor / observedLength（旧的事件条数）。原地删短之后不换句柄，
 * 下一次追加会被判定为「日志缩水」而失败。所以这里必须换一个新的。
 */
async function rebindWriter(ctx, session, eventCount) {
  const persistence = ctx.get?.('sessionPersistence')
  if (persistence === undefined || persistence === null) {
    return { rebound: false, reason: '没有持久化后端' }
  }
  const data = session.data
  const oldHandle = data?.handle

  // 本来就没有写句柄的会话（只读打开）不该因为我们而多出一个写租约
  if (oldHandle === undefined || oldHandle === null) {
    return { rebound: false, reason: '会话没有写句柄' }
  }

  try { await oldHandle.close?.() } catch { /* 已经关了也无所谓 */ }

  // 旧句柄关闭后 tracker 里的占位可能还在，先放掉再 claim
  try { persistence.tracker?.releaseClaim?.(session.id) } catch { /* 忽略 */ }

  let handle
  try {
    handle = await persistence.open(session.id, 'write')
  } catch (error) {
    return { rebound: false, reason: String(error?.message ?? error) }
  }

  try {
    data.handle = handle
    data.storedCount = eventCount
    data.closing = undefined
  } catch (error) {
    return { rebound: false, reason: `句柄已重开但绑定失败: ${String(error?.message ?? error)}` }
  }
  return { rebound: true }
}

// ---------- 视图补丁 ----------

/**
 * 给一个 Session 实例装视图补丁。幂等。
 *
 * 两层防护：
 *   · deriveEventMessage —— 会话内部增量缓存重建时，被隐藏的节点根本进不了
 *     缓存，编辑后的内容直接落进缓存。
 *   · deriveMessages —— 出口再过滤一遍。即使补丁是在会话已经派生出消息之后
 *     才挂上的（缓存里已经有未过滤的副本），这一层也能兜住。
 * @returns {boolean} 本次是否真的挂上了（已挂过返回 false）
 */
function patchSession(session) {
  if (patched.has(session)) return false
  tableOf(session)
  patched.add(session)
  // 可能已经有旧的派生缓存，先清掉，让规则从下一次调用开始生效
  resetDerivedCache(session)

  const proto = Object.getPrototypeOf(session)
  const originalMessages = proto.deriveMessages
  const originalEventMessage = proto.deriveEventMessage

  function applyRule(message) {
    if (message === null || message === undefined) return message
    const rule = tableOf(session).get(String(message.id))
    if (rule === undefined) return message
    if (rule.kind === 'hide') return null
    // 编辑规则是幂等的：内容一致时原样返回，不一致时说明磁盘写失败，用规则兜底
    return Object.freeze({ ...message, content: rule.content })
  }

  Object.defineProperty(session, 'deriveMessages', {
    configurable: true,
    writable: true,
    value: function deriveMessagesPatched() {
      const out = []
      for (const message of originalMessages.call(this)) {
        const next = applyRule(message)
        if (next !== null) out.push(next)
      }
      return out
    },
  })

  Object.defineProperty(session, 'deriveEventMessage', {
    configurable: true,
    writable: true,
    value: function deriveEventMessagePatched(event) {
      return applyRule(originalEventMessage.call(this, event))
    },
  })

  return true
}

// ---------- 事件读取辅助 ----------

function messageIdOf(event) {
  if (event.type === 'user/message') return event.data?.id
  if (event.type === 'system/message' || event.type === 'developer/message'
    || event.type === 'assistant/message' || event.type === 'tool/result') {
    return event.data?.message?.id
  }
  return undefined
}

function roleOf(event) {
  if (event.type === 'user/message') return 'user'
  if (event.type === 'tool/result') return 'tool'
  return event.data?.message?.role ?? 'system'
}

function previewOf(message) {
  if (message === null || message === undefined) return ''
  const parts = []
  for (const block of message.content ?? []) {
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    else if (block.type === 'reasoning' && typeof block.text === 'string') parts.push(`[思考] ${block.text}`)
    else if (block.type === 'tool-call') parts.push(`[工具调用 ${block.name ?? ''}]`)
  }
  return parts.join('\n')
}

  function sourceOf(event) {
    const message = event.type === 'user/message' ? event.data : event.data?.message
    return message?.source ?? null
  }

/**
 * 编辑框里应该显示的**可编辑文本**：只取 text 块。
 * 不能把 reasoning / tool-call 的占位文字算进去 —— 否则保存后
 * 这些占位文字会被写进 text 块，与原有 reasoning 块重复。
 */
function editableTextOf(message) {
  if (message === null || message === undefined) return ''
  const parts = []
  for (const block of message.content ?? []) {
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

/** 用新文本重建内容块，保留推理块与工具调用块。 */
function rebuildContent(message, text) {
  const blocks = []
  let replaced = false
  for (const block of message?.content ?? []) {
    if (block.type === 'text') {
      if (!replaced) {
        if (text !== '') blocks.push({ type: 'text', text })
        replaced = true
      }
      continue
    }
    blocks.push(block)
  }
  if (!replaced && text !== '') blocks.unshift({ type: 'text', text })
  return blocks
}

/** 用新的内容块重建同一条事件，除 content 外全部沿用原值。 */
function rebuildEvent(event, content) {
  if (event.type === 'user/message') return { ...event, data: { ...event.data, content } }
  return { ...event, data: { ...event.data, message: { ...event.data.message, content } } }
}

// ---------- 磁盘：原子替换一行 ----------

function readFrames(file) {
  const buf = fs.readFileSync(file)
  const offsets = []
  for (let i = buf.indexOf(ZSTD_MAGIC, 0); i !== -1; i = buf.indexOf(ZSTD_MAGIC, i + 4)) offsets.push(i)
  const frames = []
  for (let k = 0; k < offsets.length; k++) {
    const start = offsets[k]
    const end = k + 1 < offsets.length ? offsets[k + 1] : buf.length
    const text = zlib.zstdDecompressSync(buf.subarray(start, end)).toString('utf8')
    const rows = text.split('\n')
    const trailing = rows.at(-1) === ''
    if (trailing) rows.pop()
    frames.push({ rows, trailing })
  }
  return { frames }
}

/**
 * 把 seq 对应的事件替换成 newEvent，其余行保持原字节。
 * @returns {{ ok: true, bytes: number } | { ok: false, reason: string }}
 */
function rewriteEvent(file, seq, newEvent) {
  let decoded
  try {
    decoded = readFrames(file)
  } catch (error) {
    return { ok: false, reason: `解压失败: ${String(error?.message ?? error)}` }
  }
  const { frames } = decoded
  if (frames[0]?.rows.length !== 1) return { ok: false, reason: '首帧不是恰好一行 header' }

  let cursor = 0
  let found = false
  let total = 0
  for (const frame of frames) {
    const nextRows = []
    for (const row of frame.rows) {
      if (!row) { nextRows.push(row); continue }
      let event
      try { event = JSON.parse(row) } catch { return { ok: false, reason: '存在无法解析的行' } }
      if (event.type === 'session') { nextRows.push(row); continue }
      if (event.seq !== cursor) return { ok: false, reason: `seq 不连续（期望 ${cursor}，得到 ${event.seq}）` }
      cursor += 1
      total += 1
      if (event.seq === seq) {
        if (event.type !== newEvent.type) return { ok: false, reason: '事件类型不匹配' }
        nextRows.push(JSON.stringify(newEvent))
        found = true
      } else {
        nextRows.push(row)
      }
    }
    frame.nextRows = nextRows
  }
  if (!found) return { ok: false, reason: `找不到 seq=${seq}` }

  const chunks = frames.map(frame => zlib.zstdCompressSync(
    Buffer.from(frame.nextRows.join('\n') + (frame.trailing ? '\n' : ''), 'utf8'),
  ))
  const out = Buffer.concat(chunks)

  const dir = path.dirname(file)
  const tmp = path.join(dir, `.ctx-editor-${process.pid}-${Date.now()}.tmp`)
  try {
    fs.writeFileSync(tmp, out)

    const check = readFrames(tmp)
    if (check.frames.length !== frames.length) throw new Error('帧数不一致')
    if (check.frames[0].rows.length !== 1) throw new Error('首帧行数不是 1')
    let c = 0
    let hit = null
    for (const frame of check.frames) {
      for (const row of frame.rows) {
        if (!row) continue
        const event = JSON.parse(row)
        if (event.type === 'session') continue
        if (event.seq !== c) throw new Error(`复验 seq 不连续（期望 ${c}，得到 ${event.seq}）`)
        c += 1
        if (event.seq === seq) hit = event
      }
    }
    if (c !== total) throw new Error(`复验事件数不一致（${c} vs ${total}）`)
    if (hit === null) throw new Error('复验找不到目标事件')
    const got = JSON.stringify(hit.data?.content ?? hit.data?.message?.content ?? null)
    const want = JSON.stringify(newEvent.data?.content ?? newEvent.data?.message?.content ?? null)
    if (got !== want) throw new Error('复验内容不一致')

    fs.renameSync(tmp, file)
    return { ok: true, bytes: out.length }
  } catch (error) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp) } catch { /* 忽略 */ }
    return { ok: false, reason: String(error?.message ?? error) }
  }
}

// ---------- 对外操作 ----------

function editorFor(ctx) {
  /**
   * 把所有活着的会话都补一遍。
   * DSH 的会话是懒加载的：插件启动时 list() 通常是空的，真正的实例在
   * 打开会话时才被恢复出来。任何一次操作前扫一遍，就能覆盖加载竞态。
   * @returns 本次新挂上的补丁数量
   */
  function sweep() {
    let attached = 0
    let sessions = []
    try { sessions = ctx.sessions.list?.() ?? [] } catch { sessions = [] }
    for (const session of sessions) {
      try { if (patchSession(session)) attached += 1 } catch { /* 单个会话失败不影响其他 */ }
    }
    return attached
  }

  const live = (sessionId) => {
    sweep()
    const session = ctx.sessions.get(sessionId)
    if (session === undefined) return undefined
    patchSession(session)
    return session
  }

  function surfaceOf(session) {
    const bySeq = new Map()
    let events = []
    try { events = session.snapshotEvents?.() ?? [] } catch { events = [] }
    for (const event of events) bySeq.set(event.seq, event)
    return { bySeq, nodes: session.surface?.nodes ?? [] }
  }

  function findEntry(session, messageId) {
    const { bySeq, nodes } = surfaceOf(session)
    for (const seq of nodes) {
      const event = bySeq.get(seq)
      if (event === undefined) continue
      if (messageIdOf(event) !== messageId) continue
      return { seq, event, message: session.deriveEventMessage(event) }
    }
    return undefined
  }

  /** 会话是否空闲到可以安全改写磁盘：没有打开的 turn。 */
  function idleForDisk(session) {
    let events = []
    try { events = session.snapshotEvents?.() ?? [] } catch { return false }
    let open = false
    for (const event of events) {
      if (event.type === 'turn/start') open = true
      else if (event.type === 'turn/end') open = false
    }
    return !open
  }

  /** 取会话的磁盘文件路径（走持久化的 stat，返回 location.path）。 */
  async function fileOf(session) {
    const persistence = ctx.get?.('sessionPersistence') ?? ctx.sessionPersistence
    if (persistence?.stat === undefined) return undefined
    try {
      const snapshot = await persistence.stat(session.id)
      return snapshot?.location?.path
    } catch {
      return undefined
    }
  }

  function commitRules(session, nextTable) {
    writeRules(session.id, nextTable)
    rulesBySession.set(session, nextTable)
    resetDerivedCache(session)
  }

  return {
    list(sessionId) {
      const session = live(sessionId)
      if (session === undefined) return { ok: false, error: { code: 'NO_SESSION', message: '会话未打开' } }
      const table = tableOf(session)
      const { bySeq, nodes } = surfaceOf(session)
      const out = []
      let index = 0
      for (const seq of nodes) {
        const event = bySeq.get(seq)
        if (event === undefined) continue
        const id = messageIdOf(event)
        if (id === undefined) { index += 1; continue }
        const message = session.deriveEventMessage(event)
        const role = roleOf(event)
        out.push({
          index,
          seq,
          messageId: id,
          role,
          source: sourceOf(event),
          preview: previewOf(message).slice(0, 800),
          hidden: table.get(id)?.kind === 'hide',
          edited: table.get(id)?.kind === 'edit',
          editable: role !== 'system' && role !== 'tool',
        })
        index += 1
      }
      return { ok: true, value: { nodes: out } }
    },

    /**
     * 取一条消息的完整可编辑文本。
     * list 的 preview 会被截断（控制响应体积），编辑前必须用这个拿全文，
     * 否则超过 800 字的正文会被静默截掉。
     */
    getMessage(sessionId, messageId) {
      const session = live(sessionId)
      if (session === undefined) return { ok: false, error: { code: 'NO_SESSION', message: '会话未打开' } }
      const entry = findEntry(session, messageId)
      if (entry === undefined) return { ok: false, error: { code: 'NOT_FOUND', message: '找不到这条消息' } }
      const role = roleOf(entry.event)
      return {
        ok: true,
        value: {
          messageId,
          seq: entry.seq,
          role,
          editable: role !== 'system' && role !== 'tool',
          text: editableTextOf(entry.message),
          length: editableTextOf(entry.message).length,
        },
      }
    },

    async edit(sessionId, messageId, text) {
      const session = live(sessionId)
      if (session === undefined) return { ok: false, error: { code: 'NO_SESSION', message: '会话未打开' } }

      const entry = findEntry(session, messageId)
      if (entry === undefined) return { ok: false, error: { code: 'NOT_FOUND', message: '找不到这条消息' } }
      const role = roleOf(entry.event)
      if (role === 'system') return { ok: false, error: { code: 'PROTECTED_HEAD', message: '系统提示词不可编辑' } }
      if (role === 'tool') return { ok: false, error: { code: 'NOT_EDITABLE', message: '工具返回的内容不支持编辑' } }

      // ---------- ① 内存：原地换内容 ----------
      const content = rebuildContent(entry.message, text)
      const replacement = rebuildEvent(entry.event, content)
      try {
        if (!Array.isArray(session.log)) throw new Error('log 不是数组')
        session.log[entry.seq] = replacement
        // DSH 0.3：session.data.events 是 Host 读事件、发给客户端和刷盘的来源，
        // 必须同步替换，否则刷新后界面又会变回旧内容。
        const dataEvents = session.data?.events
        if (Array.isArray(dataEvents)) dataEvents[entry.seq] = replacement
      } catch (error) {
        return { ok: false, error: { code: 'MEMORY_REWRITE_FAILED', message: String(error?.message ?? error) } }
      }
      resetDerivedCache(session)

      // 规则里也记一份（磁盘写失败时，重启后仍能看到修改）
      const nextTable = new Map(tableOf(session))
      nextTable.set(messageId, { kind: 'edit', content })
      commitRules(session, nextTable)

      // ---------- ② 磁盘：原子替换 ----------
      let disk = { status: 'skipped', reason: '会话正忙（有打开的 turn），稍后可重试' }
      if (idleForDisk(session)) {
        const file = await fileOf(session)
        if (file === undefined) {
          disk = { status: 'skipped', reason: '找不到会话文件（可能尚未落盘）' }
        } else {
          try { await ctx.sessions.flush?.(session) } catch { /* 继续 */ }
          const result = rewriteEvent(file, entry.seq, replacement)
          disk = result.ok
            ? { status: 'written', bytes: result.bytes }
            : { status: 'failed', reason: result.reason }
        }
      }

      return { ok: true, value: { applied: 'memory', disk, text, seq: entry.seq } }
    },

    setHidden(sessionId, messageId, hidden) {
      const session = live(sessionId)
      if (session === undefined) return { ok: false, error: { code: 'NO_SESSION', message: '会话未打开' } }
      const entry = findEntry(session, messageId)
      if (entry === undefined) return { ok: false, error: { code: 'NOT_FOUND', message: '找不到这条消息' } }
      if (roleOf(entry.event) === 'system') return { ok: false, error: { code: 'PROTECTED_HEAD', message: '系统提示词不可隐藏' } }

      const next = new Map(tableOf(session))
      if (hidden) next.set(messageId, { kind: 'hide' })
      else next.delete(messageId)
      commitRules(session, next)
      return { ok: true, value: { hidden } }
    },

    reset(sessionId) {
      const session = live(sessionId)
      if (session === undefined) return { ok: false, error: { code: 'NO_SESSION', message: '会话未打开' } }
      const cleared = tableOf(session).size
      commitRules(session, new Map())
      return { ok: true, value: { cleared } }
    },

    /** 列出当前日志里的轮次区间，供前端渲染「删除本轮」。 */
    listTurns(sessionId) {
      const session = live(sessionId)
      if (session === undefined) return { ok: false, error: { code: 'NO_SESSION', message: '会话未打开' } }
      let events = []
      try { events = session.snapshotEvents?.() ?? [] } catch { events = [] }
      const { regions, problem } = turnRegions(events)
      const head = protectedHeadOf(events)
      const turns = regions.map(region => {
        const slice = events.slice(region.start, region.end + 1)
        const human = slice.find(event => event.type === 'user/message' && event.data?.source?.kind === 'user')
        const assistant = slice.filter(event => event.type === 'assistant/message')
        const modelEvents = slice.filter(event => (
          event.type === 'assistant/message'
          || event.type === 'assistant/attempt'
          || event.type === 'tool/call'
          || event.type === 'tool/result'
          || event.type === 'job/registered'
          || event.type === 'job/settled'
          || event.type === 'llm/retry'
          || event.type === 'llm/retry-started'
          || event.type === 'tool/ptc-dispatch-start'
          || event.type === 'tool/ptc-dispatch'
          || event.type === 'plugin:translator/request'
          || event.type === 'plugin:translator/result'
        ))
        // 与 UI 的 TurnTailNodeView 判定一致：有带非空文本块的 assistant/message，
        // 才会渲染带 assistant-actions 的 MessageIconActions 行；
        // 这类轮次已有操作行内的删除图标，turnTail 不再重复给。
        const closingAssistant = assistant.some(event => (event.data?.message?.content ?? [])
          .some(block => block?.type === 'text' && typeof block.text === 'string' && block.text.trim() !== ''))
        return {
          turn: region.turn,
          startSeq: region.start,
          endSeq: region.end,
          events: region.end - region.start + 1,
          preview: human === undefined ? '' : previewOf({ content: human.data?.content }).slice(0, 200),
          humanId: human?.data?.id,
          humanSeq: human?.seq,
          assistantIds: assistant.map(event => event.data?.message?.id).filter(id => typeof id === 'string'),
          hasModel: slice.some(event => event.type === 'assistant/message' || event.type === 'assistant/attempt'),
          modelEvents: modelEvents.length,
          modelDeletable: modelEvents.length > 0,
          closingAssistant,
          // 没有带正文的最终助手消息时，消息操作行不会渲染；
          // 这种轮次从轮次尾部提供「彻底删除这一轮」入口。
          purgeable: closingAssistant !== true,
          deletable: region.turn >= 1 && !(head >= 0 && head >= region.start && head <= region.end),
          // 「删除这一轮的思考与骨架、保留提问」只对带真人提问的轮次有意义。
          keepPromptable: human !== undefined,
        }
      })
      return { ok: true, value: { turns, open: problem, protectedHead: head } }
    },

    /**
     * 公共的「把计划落到磁盘 + 同步内存/缓存/句柄」。两种删除共用。
     * 先刷盘取最新事件，再按会话是否空闲、计划是否合法逐步执行。
     */
    async commitDeletion(sessionId, makePlan) {
      const session = live(sessionId)
      if (session === undefined) return { ok: false, error: { code: 'NO_SESSION', message: '会话未打开' } }

      // 会话正忙时绝不碰：打开着的 turn 会让磁盘和内存永久错位
      if (!idleForDisk(session)) {
        return { ok: false, error: { code: 'BUSY', message: '会话正在运行（有打开的轮次），等它停下来再删' } }
      }
      try {
        const agents = ctx.get?.('agents')
        const agent = agents?.get?.(session.id)
        if (agent !== undefined && agent !== null && agent.status === 'running') {
          return { ok: false, error: { code: 'BUSY', message: '这个会话的 agent 正在跑，等它停下来再删' } }
        }
      } catch { /* 拿不到 agent 就按空闲处理 */ }

      // 先把内存里还没落盘的事件刷完，否则磁盘上的日志比内存短
      try { await ctx.sessions.flush?.(session) } catch { /* 继续，后面还会校验 */ }

      let events = []
      try { events = session.snapshotEvents?.() ?? [] } catch { events = [] }
      if (events.length === 0) {
        return { ok: false, error: { code: 'NO_EVENTS', message: '会话里没有事件（还没落盘）' } }
      }

      const plan = makePlan(events)
      if (plan.ok !== true) {
        return { ok: false, error: { code: plan.code, message: plan.reason } }
      }

      // ---------- ① 磁盘 ----------
      const file = await fileOf(session)
      if (file === undefined) {
        return { ok: false, error: { code: 'NO_FILE', message: '找不到会话文件，无法改写磁盘' } }
      }
      // 落盘前关掉旧写句柄，避免它在 rename 后才写进来
      const persistence = ctx.get?.('sessionPersistence')
      const oldHandle = session.data?.handle
      let closedOld = false
      if (oldHandle !== undefined && oldHandle !== null) {
        try { await oldHandle.close?.(); closedOld = true } catch { /* 忽略 */ }
      }
      try { persistence?.tracker?.releaseClaim?.(session.id) } catch { /* 忽略 */ }

      const written = rewriteLogFile(file, plan.events, { expectBefore: events.length })
      if (written.ok !== true) {
        // 磁盘没写成 → 内存一点没动，重开句柄恢复原状
        try { await rebindWriter(ctx, session, events.length) } catch { /* 忽略 */ }
        return { ok: false, error: { code: 'DISK_FAILED', message: `写磁盘失败：${written.reason}` } }
      }

      // ---------- ② 内存 ----------
      const frozen = Object.freeze(plan.events.map(event => Object.freeze(event)))
      try {
        refillEvents(session.log, frozen)
        const dataEvents = session.data?.events
        if (Array.isArray(dataEvents)) refillEvents(dataEvents, frozen)
        if (session.data !== undefined && session.data !== null) session.data.eventsSnapshot = undefined
        session.firstLiveSeq = frozen.length
        session.firstLifecycleSeq = frozen.length
      } catch (error) {
        return { ok: false, error: { code: 'MEMORY_FAILED', message: `磁盘已改但内存同步失败：${String(error?.message ?? error)}，请重启 DSH` } }
      }

      resetDerivedCache(session)
      resetSurface(session)

      // 被删事件里如果有这次的规则目标，规则也一起清掉
      try {
        const alive = new Set()
        for (const event of frozen) {
          const id = messageIdOf(event)
          if (id !== undefined) alive.add(id)
        }
        const table = tableOf(session)
        const next = new Map([...table].filter(([id]) => alive.has(id)))
        if (next.size !== table.size) commitRules(session, next)
      } catch { /* 忽略 */ }

      // ---------- ③ 缓存 ----------
      const cleared = resetSessionCaches(ctx, session)
      const agentNotes = syncAgent(ctx, session, frozen)

      // ---------- ④ 重新绑定写句柄 ----------
      const rebound = await rebindWriter(ctx, session, frozen.length)

      // ---------- ⑤ 清掉磁盘上的投影检查点 ----------
      // 它保存的是删除前折出的 turnOutline / 标题摘要，不删就留旧内容
      let projectionCache = []
      try { projectionCache = await dropProjectionCache(ctx, session.id, file) } catch { /* 忽略 */ }

      return {
        ok: true,
        value: {
          deletedEvents: plan.deletedSeqs.length,
          remainingEvents: frozen.length,
          bytes: written.bytes,
          closedOldHandle: closedOld,
          writer: rebound,
          clearedCaches: cleared,
          projectionCache,
          agent: agentNotes,
          sessionEmpty: sessionIsEmpty(frozen),
        },
      }
    },

    /**
     * 与 commitDeletion 相同的落盘/内存/缓存同步流程；结束后如果日志已经没有
     * 任何对话内容（删光了），就把整个会话从运行时与磁盘上一并摘掉。
     */
    async commitDeletionAndMaybeRemove(sessionId, makePlan) {
      const result = await this.commitDeletion(sessionId, makePlan)
      if (result.ok !== true) return result
      if (result.value.sessionEmpty !== true) return result
      const session = live(sessionId)
      if (session === undefined) return result
      const file = await fileOf(session)
      result.value.sessionRemoved = await removeSessionData(ctx, session, file)
      return result
    },

    /**
     * 删掉整轮对话（用户提问 + 模型回复 + 工具 + 骨架）。
     * @param {number[]} turns 轮次号（从 1 开始）
     */
    async deleteTurns(sessionId, turns, options = {}) {
      const wanted = (Array.isArray(turns) ? turns : []).map(Number)
      if (wanted.length === 0) return { ok: false, error: { code: 'EMPTY', message: '没有指定要删除的轮次' } }
      const purge = options?.purge === true
      let remainingTurns = null
      const result = await this.commitDeletionAndMaybeRemove(sessionId, events => {
        const plan = purge ? planPurgeDeletion(events, wanted) : planTurnDeletion(events, wanted)
        if (plan.ok === true) remainingTurns = plan.turnMap.size
        return plan
      })
      if (result.ok === true) {
        result.value.deletedTurns = wanted
        result.value.remainingTurns = remainingTurns
        result.value.purge = purge
      }
      return result
    },

    /**
     * 删除这一轮的思考块 / 回复 / 工具与结果 / 轮次骨架，只保留该轮真人提问。
     * 提问落到轮次之外（orphan user/message），下一轮模型仍能看到它。
     * @param {{ turns?: number[], messageIds?: string[] }} target
     */
    async deletePromptOnly(sessionId, target) {
      const turns = (Array.isArray(target?.turns) ? target.turns : []).map(Number)
      // 前端传的是助手消息 id：定位它所属的轮次
      let events = []
      const session = live(sessionId)
      if (session !== undefined) {
        try { events = session.snapshotEvents?.() ?? [] } catch { events = [] }
      }
      const wanted = new Set(turns)
      const { regions } = turnRegions(events)
      for (const id of target?.messageIds ?? []) {
        const key = String(id)
        for (const event of events) {
          if (messageIdOf(event) !== key) continue
          const region = regions.find(candidate => event.seq >= candidate.start && event.seq <= candidate.end)
          if (region !== undefined) wanted.add(region.turn)
        }
      }
      const list = [...wanted].sort((a, b) => a - b)
      if (list.length === 0) return { ok: false, error: { code: 'EMPTY', message: '没有指定要删除的轮次' } }
      let remainingTurns = null
      const result = await this.commitDeletionAndMaybeRemove(sessionId, logEvents => {
        const plan = planKeepPromptDeletion(logEvents, list)
        if (plan.ok === true) remainingTurns = plan.turnMap.size
        return plan
      })
      if (result.ok === true) {
        result.value.deletedTurns = list
        result.value.remainingTurns = remainingTurns
        result.value.keepPrompt = true
      }
      return result
    },

    /**
     * 局部删除：只删某轮的「模型思考块」或「用户信息」，保留轮次骨架。
     * @param {'model'|'user'} kind
     * @param {{ turns?: number[], messageIds?: string[] }} target
     */
    async deletePartial(sessionId, kind, target) {
      const options = {
        kind,
        turns: (Array.isArray(target?.turns) ? target.turns : []).map(Number),
        messageIds: Array.isArray(target?.messageIds) ? target.messageIds.map(String) : [],
      }
      if (options.turns.length === 0 && options.messageIds.length === 0) {
        return { ok: false, error: { code: 'EMPTY', message: '没有指定要删除的目标' } }
      }
      const result = await this.commitDeletionAndMaybeRemove(sessionId, events => planPartialDeletion(events, options))
      if (result.ok === true) result.value.kind = kind
      return result
    },
  }
}

// ---------- 插件入口 ----------

export const name = 'ctx-editor'
export const inject = ['sessions']

export function apply(ctx) {
  const editor = editorFor(ctx)

  const attach = (session) => {
    try {
      if (patchSession(session)) {
        ctx.logger?.debug?.(`[ctx-editor] 已接管会话 ${String(session.id)}`)
      }
    } catch (error) {
      ctx.logger?.warn?.(`[ctx-editor] 无法给会话装补丁: ${String(error)}`)
    }
  }

  // ① 启动时扫一遍（通常为空：会话是懒加载的）
  try {
    for (const session of ctx.sessions.list?.() ?? []) attach(session)
  } catch { /* 忽略 */ }

  // ② 会话进入 store 时立刻接管。这是最可靠的时机：
  //    session/created 在 enter() 之后同步触发，比 agent/created 早一整个环节，
  //    而 agent/created 要等异步 setup 完成才发，会漏掉恢复中的会话。
  ctx.on('session/created', (session) => attach(session), { global: true })

  // ③ 保留 agent/created 作为兜底（某些路径可能只发 agent 事件）
  ctx.on('agent/created', ({ agent }) => {
    if (agent?.session !== undefined) attach(agent.session)
  })

  ctx.inject(['connection'], (scope) => {
    scope.connection.fetch.register({
      path: '/api/ctx-editor',
      methods: ['POST'],
      requestBody: 'buffered',
      async fetch(request) {
        let body
        try {
          body = await request.json()
        } catch {
          return json({ ok: false, error: { code: 'BAD_REQUEST', message: '请求体不是合法 JSON' } }, 400)
        }
        const { op, sessionId, messageId, text, turns, kind, messageIds } = body ?? {}
        if (typeof sessionId !== 'string' || sessionId === '') {
          return json({ ok: false, error: { code: 'BAD_REQUEST', message: '缺少 sessionId' } }, 400)
        }
        try {
          switch (op) {
            case 'list':
              return json(editor.list(sessionId))
            case 'get':
              return json(editor.getMessage(sessionId, String(messageId)))
            case 'edit':
              return json(await editor.edit(sessionId, String(messageId), String(text ?? '')))
            case 'hide':
              return json(editor.setHidden(sessionId, String(messageId), true))
            case 'show':
              return json(editor.setHidden(sessionId, String(messageId), false))
            case 'reset':
              return json(editor.reset(sessionId))
            case 'listTurns':
              return json(editor.listTurns(sessionId))
            case 'deleteTurns':
              return json(await editor.deleteTurns(sessionId, turns, { purge: body?.purge === true }))
            case 'deletePartial':
              return json(await editor.deletePartial(sessionId, kind, { turns, messageIds }))
            case 'deletePromptOnly':
              return json(await editor.deletePromptOnly(sessionId, { turns, messageIds }))
            default:
              return json({ ok: false, error: { code: 'BAD_REQUEST', message: `未知操作 ${String(op)}` } }, 400)
          }
        } catch (error) {
          ctx.logger?.warn?.(`[ctx-editor] ${String(op)} 失败: ${String(error)}`)
          return json({ ok: false, error: { code: 'INTERNAL', message: String(error?.message ?? error) } }, 500)
        }
      },
    })
  })
}

function json(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

export default { name, inject, apply }
