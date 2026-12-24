/** 上下文编辑器 — Host 半。
 *
 * 「编辑」是非破坏性的：
 *   ① 会话日志文件（磁盘原文）从不因编辑被改写，永远保留原文；
 *   ② 规则文件先落盘成功，再把修改后的内容覆盖到会话内存事件（session.log / session.data.events）
 *      并叠加 deriveMessages / deriveEventMessage 补丁，模型与界面立即看到新内容；
 *   ③ 重置（reset）随时从 originalContent / 磁盘原文恢复，绝不丢原文。
 *
 * 「隐藏」用规则文件 + deriveMessages 出口过滤实现；空消息会被 provider
 * 拒绝，所以隐藏不能靠改内容实现，编辑也拒绝产出空 content。
 *
 * 「删除轮次」是唯一会改变事件总数的操作。写盘时把编辑规则涉及的消息还原为磁盘原文后再重排，
 * 保证磁盘原文不被后续删除悄悄污染；内存中仍保留编辑后的内容。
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
import { planTurnDeletion, planPurgeDeletion, planPartialDeletion, planKeepPromptDeletion, turnRegions, turnsAtSeqs, repairOrphanBeforeHead, protectedHeadOf, rewriteLogFile, decodeFrames, sessionIsEmpty } from './delete.js'

/** session -> Map<messageId, rule>，rule = { kind:'hide' } | { kind:'edit', content, originalContent } */
const rulesBySession = new WeakMap()

/** 已打补丁的 session 实例 */
const patched = new WeakSet()

/** 会话级串行锁：同一 sessionId 的写操作（编辑/隐藏/还原/删除）严格排队执行。 */
const sessionLocks = new Map()

function withSessionLock(sessionId, fn) {
  const key = String(sessionId)
  const prev = sessionLocks.get(key) ?? Promise.resolve()
  const next = prev.catch(() => {}).then(fn)
  const tail = next.catch(() => {})
  sessionLocks.set(key, tail)
  void tail.finally(() => { if (sessionLocks.get(key) === tail) sessionLocks.delete(key) })
  return next
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/** agent 是否处于非空闲状态（含 phase.kind === 'maintenance' 等，不只看 status）。 */
function isAgentBusy(agent) {
  if (agent === undefined || agent === null) return false
  if (agent.status === 'running') return true
  if (typeof agent.phase?.kind === 'string' && agent.phase.kind !== 'idle') return true
  return false
}

function cloneContent(content) {
  try { return structuredClone(content) } catch { return JSON.parse(JSON.stringify(content)) }
}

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
        table.set(entry.target, {
          kind: 'edit',
          content: entry.content,
          originalContent: Array.isArray(entry.originalContent) ? entry.originalContent : undefined,
        })
      }
    }
  } catch { /* 无文件即无规则 */ }
  return table
}

function writeRules(sessionId, table) {
  const dir = storeDir()
  fs.mkdirSync(dir, { recursive: true })
  const rules = [...table.entries()].map(([target, rule]) => (
    rule.kind === 'hide'
      ? { target, kind: 'hide' }
      : { target, kind: 'edit', content: rule.content, ...(Array.isArray(rule.originalContent) ? { originalContent: rule.originalContent } : {}) }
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

  invalidateProjectionCells(ctx, session, done)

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

/** 只清 sessionData / sessionProjections 的按视图缓存 cell（编辑/还原后让 turnOutline 等立即重折）。 */
function invalidateProjectionCells(ctx, session, done = []) {
  let view
  try { view = session.readonlyView() } catch { view = undefined }
  try {
    const entries = ctx?.get?.('sessionData')?.states?.entries
    if (entries instanceof Map && view !== undefined) {
      for (const entry of entries.values()) clearCells(entry, view)
      done.push('sessionData')
    }
  } catch { /* 忽略 */ }
  try {
    const viewCells = ctx?.get?.('sessionProjections')?.viewCells
    if (viewCells instanceof Map && view !== undefined) {
      for (const entry of viewCells.values()) clearCells(entry, view)
      done.push('sessionProjections')
    }
  } catch { /* 忽略 */ }
  return done
}

/** 清掉 surface 的已投影消息缓存，使界面与模型下一次读取拿到编辑后的新内容。 */
function clearProjectedMessagesCache(session) {
  try {
    const cache = session.surfaceManager?._state?.projectedMessages
    if (cache instanceof Map) cache.clear()
  } catch { /* 忽略 */ }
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
    if (isAgentBusy(agent)) {
      return { ok: false, reason: '会话仍在运行或维护中，稍后再删', notes }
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

  // ⑤b 会话刚被 detach：session/disposed 触发的写回与持久化收尾是异步的。
  //     先等它们落定，否则我们删完目录之后收尾流程还把日志写成空壳、或把缓存 put 排在 delete 后面。
  try {
    const persistence = ctx.get?.('sessionPersistence') ?? ctx.sessionPersistence
    const closing = persistence?.tracker?.closeCompletion?.(id)
    if (closing !== undefined && typeof closing.then === 'function') await closing
  } catch { /* 忽略 */ }
  try {
    const cache = ctx.get?.('sessionProjectionCache')
    cache?.markClean?.(session)
    cache?.dirty?.delete?.(session)
    await cache?.table?.delete?.(id)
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

/** 仅用于删除会话：等待正在运行的 agent 停下来；超时返回 false。 */
function waitAgentIdle(agent, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false
    let timer
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    timer = setTimeout(() => finish(false), timeoutMs)
    try {
      Promise.resolve(agent.whenIdle?.()).then(() => finish(true), () => finish(false))
    } catch {
      finish(false)
    }
  })
}

/** 会话 id 只允许安全的文件名字符；任何路径分隔符、.. 都直接拒绝。 */
function isSafeSessionId(id) {
  return typeof id === 'string'
    && id !== ''
    && id.length <= 200
    && /^[A-Za-z0-9._-]+$/.test(id)
    && id !== '.'
    && id !== '..'
    && !id.includes('..')
}

/**
 * 冷会话（未打开、不在运行时）的彻底删除。
 *
 * 没有 session/disposed 可发，所以直接处理落盘的东西：
 *   ① 日志目录（目录名必须就是会话 id，否则只删日志文件本身）
 *   ② 投影缓存记录
 *   ③ 工作区成员、归档、置顶
 *   ④ 本插件自己的规则文件
 *   ⑤ 发 api-session/removed 让已连接的客户端立刻摘掉这一行
 */
async function removeColdSessionData(ctx, id, file) {
  const notes = []
  const persistence = ctx.get?.('sessionPersistence') ?? ctx.sessionPersistence

  // 先确认后端里确实有落盘产物（不能只靠内存里的 pending 记录）。
  let onDisk = file
  if (typeof onDisk !== 'string' || onDisk === '') {
    try {
      const listed = await persistence?.list?.()
      const hit = Array.isArray(listed) ? listed.find(item => item?.header?.id === id) : undefined
      if (typeof hit?.location?.path === 'string') onDisk = hit.location.path
    } catch { /* 忽略 */ }
  }
  if (typeof onDisk !== 'string' || onDisk === '') {
    return { ok: false, error: { code: 'NOT_FOUND', message: '找不到这个会话的存储文件' } }
  }

  {
    const logDir = path.dirname(onDisk)
    const base = path.basename(logDir)
    try {
      if (base === id || base === `session-${id}`) {
        fs.rmSync(logDir, { recursive: true, force: true })
        notes.push('sessionDir')
      } else {
        fs.rmSync(onDisk, { force: true })
        notes.push('logFile')
      }
    } catch (error) {
      return { ok: false, error: { code: 'IO', message: `删除会话日志失败: ${String(error?.message ?? error)}` } }
    }
  }

  // 持久化后端的内存台账：丢掉可能残留的 pending / cold-log 记忆。
  try {
    const tracker = persistence?.tracker
    const pendingMap = tracker?.pending
    if (pendingMap instanceof Map) pendingMap.delete(id)
    const writers = tracker?.writers
    if (writers instanceof Map) writers.delete(id)
    persistence?.coldLogMemo?.delete?.(id)
  } catch { /* 忽略 */ }

  try {
    const cache = ctx.get?.('sessionProjectionCache')
    await cache?.table?.delete?.(id)
    notes.push('projectionCache')
  } catch { /* 忽略 */ }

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

  try {
    fs.rmSync(storePath(id), { force: true })
    notes.push('rules')
  } catch { /* 忽略 */ }

  try {
    ctx.emit?.('api-session/removed', id)
  } catch { /* 忽略 */ }

  return { ok: true, notes }
}

/** 只在 tracker.writers 里仍是旧句柄（或已无条目）时才释放 claim，绝不误删新句柄的租约。 */
function releaseClosedHandleClaim(tracker, sessionId, oldHandle) {
  try {
    if (!tracker) return
    if (tracker.writers instanceof Map) {
      if (tracker.writers.get(sessionId) === oldHandle || !tracker.writers.has(sessionId)) {
        tracker.releaseClaim?.(sessionId)
      }
      return
    }
    tracker.releaseClaim?.(sessionId)
  } catch { /* 忽略 */ }
}

/**
 * 用新日志长度重开写句柄（有限重试，失败如实上报，绝不假报成功）。
 * 句柄里记着 cursor（旧的事件条数），原地删短之后不换句柄会触发「日志缩水」或写不进去。
 *
 * @param {boolean} alreadyClosed 调用方是否已经关闭过 oldHandle
 */
async function rebindWriter(ctx, session, eventCount, alreadyClosed = false) {
  const persistence = ctx.get?.('sessionPersistence')
  if (persistence === undefined || persistence === null) {
    return { rebound: false, hadHandle: false, reason: '没有持久化后端' }
  }
  const data = session.data
  const oldHandle = data?.handle

  // 本来就没有写句柄的会话（只读打开）不该因为我们而多出一个写租约
  if (oldHandle === undefined || oldHandle === null) {
    return { rebound: false, hadHandle: false, reason: '会话原本没有写句柄' }
  }

  if (!alreadyClosed) {
    try { await oldHandle.close?.() } catch (error) {
      return { rebound: false, hadHandle: true, reason: `关闭旧句柄失败: ${String(error?.message ?? error)}` }
    }
  }
  releaseClosedHandleClaim(persistence.tracker, session.id, oldHandle)

  const delays = [0, 60, 180]
  let lastReason = 'unknown'
  for (const delay of delays) {
    if (delay > 0) await sleep(delay)
    try {
      const closing = persistence.tracker?.closeCompletion?.(session.id)
      if (closing && typeof closing.then === 'function') await closing
    } catch { /* 忽略 */ }
    try {
      const handle = await persistence.open(session.id, 'write')
      try {
        data.handle = handle
        data.storedCount = eventCount
        data.closing = undefined
      } catch (error) {
        return { rebound: false, hadHandle: true, reason: `句柄已重开但绑定失败: ${String(error?.message ?? error)}` }
      }
      return { rebound: true, hadHandle: true }
    } catch (error) {
      lastReason = String(error?.message ?? error)
    }
  }
  return { rebound: false, hadHandle: true, reason: lastReason }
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
function patchSession(session, ctx) {
  if (patched.has(session)) return false
  const table = tableOf(session)
  patched.add(session)
  // 重开的会话从磁盘载入的是原文：按已保存的 edit 规则在内存覆盖一次，让界面与模型都看到新内容
  overlayEditRulesInMemory(session, table)
  resetDerivedCache(session)
  clearProjectedMessagesCache(session)
  if (ctx) invalidateProjectionCells(ctx, session)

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

// ---------- 内存内容覆盖与磁盘原文读取 ----------

function rawContentOfEvent(event) {
  return event?.type === 'user/message' ? event.data?.content : event?.data?.message?.content
}

function eventArraysOf(session) {
  const out = []
  if (Array.isArray(session.log)) out.push(session.log)
  try {
    const dataEvents = session.data?.events
    if (Array.isArray(dataEvents) && dataEvents !== session.log) out.push(dataEvents)
  } catch { /* 忽略 */ }
  return out
}

/** 按当前 edit 规则把内容覆盖到会话内存事件数组（不改磁盘、不改 seq/类型）。 */
function overlayEditRulesInMemory(session, table) {
  if (!(table instanceof Map)) return
  let hasEdit = false
  for (const rule of table.values()) if (rule?.kind === 'edit') { hasEdit = true; break }
  if (!hasEdit) return
  for (const arr of eventArraysOf(session)) {
    for (let i = 0; i < arr.length; i++) {
      const ev = arr[i]
      if (ev === null || typeof ev !== 'object') continue
      const id = messageIdOf(ev)
      if (id === undefined) continue
      const rule = table.get(id)
      if (rule?.kind !== 'edit') continue
      if (rawContentOfEvent(ev) === rule.content) continue
      arr[i] = rebuildEvent(ev, rule.content)
    }
  }
}

/** 把指定 messageId 的内存事件内容恢复为给定内容。 */
function restoreInMemoryContents(session, idsSet, contentById) {
  for (const arr of eventArraysOf(session)) {
    for (let i = 0; i < arr.length; i++) {
      const ev = arr[i]
      if (ev === null || typeof ev !== 'object') continue
      const id = messageIdOf(ev)
      if (id === undefined || !idsSet.has(id) || !contentById.has(id)) continue
      const content = contentById.get(id)
      if (rawContentOfEvent(ev) === content) continue
      arr[i] = rebuildEvent(ev, content)
    }
  }
}

/** 从当前磁盘日志文件读取原始消息内容（messageId -> content，首个出现的为准）。 */
function diskOriginalContents(file) {
  const map = new Map()
  if (typeof file !== 'string' || file === '') return map
  try {
    const frames = decodeFrames(file)
    for (const frame of frames) {
      for (const row of frame.rows) {
        if (!row) continue
        let ev
        try { ev = JSON.parse(row) } catch { continue }
        if (!ev || ev.type === 'session') continue
        const id = messageIdOf(ev)
        if (id !== undefined && !map.has(id)) map.set(id, rawContentOfEvent(ev))
      }
    }
  } catch { /* 读不到就用规则里的 originalContent */ }
  return map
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
      try { if (patchSession(session, ctx)) attached += 1 } catch { /* 单个会话失败不影响其他 */ }
    }
    return attached
  }

  const live = (sessionId) => {
    sweep()
    const session = ctx.sessions.get(sessionId)
    if (session === undefined) return undefined
    patchSession(session, ctx)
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

  /**
   * 返回非空闲原因（字符串）；空闲可安全删除时返回 null。
   * 除 status 外还看 phase.kind（维护 maintenance 也算忙）以及未闭合的 turn / compaction。
   */
  function busyReason(session) {
    try {
      const agent = ctx.get?.('agents')?.get?.(session.id)
      if (isAgentBusy(agent)) return '这个会话的 agent 正在运行或维护中，等它停下来再删'
    } catch { /* 拿不到 agent 时继续看日志边界 */ }
    let events = []
    try { events = session.snapshotEvents?.() ?? [] } catch { return '读取会话事件失败' }
    let openTurn = false
    const openCompactions = new Set()
    for (const event of events) {
      if (event.type === 'turn/start') openTurn = true
      else if (event.type === 'turn/end') openTurn = false
      else if (event.type === 'compaction/start' && typeof event.data?.compactionId === 'string') openCompactions.add(event.data.compactionId)
      else if (event.type === 'compaction/end' && typeof event.data?.compactionId === 'string') openCompactions.delete(event.data.compactionId)
    }
    if (openTurn) return '会话正在运行（有打开的轮次），等它停下来再删'
    if (openCompactions.size > 0) return '会话正在压缩上下文（compaction 进行中），稍后再删'
    return null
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
      return withSessionLock(sessionId, async () => {
        const session = live(sessionId)
        if (session === undefined) return { ok: false, error: { code: 'NO_SESSION', message: '会话未打开' } }
        if (typeof text !== 'string') return { ok: false, error: { code: 'BAD_TEXT', message: '修改内容必须是字符串' } }

        const entry = findEntry(session, messageId)
        if (entry === undefined) return { ok: false, error: { code: 'NOT_FOUND', message: '找不到这条消息' } }
        const role = roleOf(entry.event)
        if (role === 'system') return { ok: false, error: { code: 'PROTECTED_HEAD', message: '系统提示词不可编辑' } }
        if (role === 'tool') return { ok: false, error: { code: 'NOT_EDITABLE', message: '工具返回的内容不支持编辑' } }

        const content = rebuildContent(entry.message, text)
        const textOnlyEmpty = content.every(b => b?.type === 'text') && editableTextOf({ content }).trim() === ''
        if (content.length === 0 || textOnlyEmpty) {
          return { ok: false, error: { code: 'EMPTY_TEXT', message: '修改后的文本不能为空（空消息会被模型接口拒绝）' } }
        }

        const table = tableOf(session)
        const prevRule = table.get(messageId)
        const originalContent = prevRule?.kind === 'edit' && Array.isArray(prevRule.originalContent)
          ? prevRule.originalContent
          : cloneContent(rawContentOfEvent(entry.event) ?? content)

        const nextTable = new Map(table)
        nextTable.set(messageId, { kind: 'edit', content, originalContent })

        // 先写规则文件；失败则内存完全不动
        try { commitRules(session, nextTable) } catch (error) {
          return { ok: false, error: { code: 'RULES_WRITE_FAILED', message: `写入编辑规则失败，未做任何修改：${String(error?.message ?? error)}` } }
        }

        // 再覆盖内存事件内容（磁盘原文文件保持不变）
        overlayEditRulesInMemory(session, new Map([[messageId, { kind: 'edit', content }]]))
        resetDerivedCache(session)
        clearProjectedMessagesCache(session)
        invalidateProjectionCells(ctx, session)

        return {
          ok: true,
          value: {
            applied: 'memory',
            disk: { status: 'kept-original', reason: '原始日志文件未改动，可随时还原' },
            text,
            seq: entry.seq,
            messageId,
          },
        }
      })
    },

    async setHidden(sessionId, messageId, hidden) {
      return withSessionLock(sessionId, async () => {
        const session = live(sessionId)
        if (session === undefined) return { ok: false, error: { code: 'NO_SESSION', message: '会话未打开' } }
        const entry = findEntry(session, messageId)
        if (entry === undefined) return { ok: false, error: { code: 'NOT_FOUND', message: '找不到这条消息' } }
        if (roleOf(entry.event) === 'system') return { ok: false, error: { code: 'PROTECTED_HEAD', message: '系统提示词不可隐藏' } }

        const oldRule = tableOf(session).get(messageId)
        const next = new Map(tableOf(session))
        if (hidden) next.set(messageId, { kind: 'hide' })
        else next.delete(messageId)
        try { commitRules(session, next) } catch (error) {
          return { ok: false, error: { code: 'RULES_WRITE_FAILED', message: `写入规则失败：${String(error?.message ?? error)}` } }
        }
        // 若之前是编辑规则被隐藏/取消隐藏覆盖掉，把内存内容恢复为原文，避免孤儿内存改动
        if (oldRule?.kind === 'edit') {
          const contentMap = new Map()
          const original = Array.isArray(oldRule.originalContent)
            ? oldRule.originalContent
            : diskOriginalContents(await fileOf(session)).get(messageId)
          if (Array.isArray(original)) contentMap.set(messageId, original)
          restoreInMemoryContents(session, new Set([messageId]), contentMap)
          resetDerivedCache(session)
          clearProjectedMessagesCache(session)
          invalidateProjectionCells(ctx, session)
        }
        return { ok: true, value: { hidden } }
      })
    },

    /** 无损修复系统提示头顺序（支持已打开的 live 会话与未打开/加载失败的冷会话）。 */
    async repairHead(sessionId) {
      return withSessionLock(sessionId, async () => {
        const session = live(sessionId)
        if (session !== undefined) {
          return this.commitDeletion(sessionId, events => {
            const fixed = repairOrphanBeforeHead(events)
            if (fixed.ok !== true) return fixed
            return { ok: true, events: fixed.events, deletedSeqs: [], turnMap: fixed.turnMap, repaired: true, movedCount: fixed.movedCount }
          })
        }
        // 冷会话（例如报「历史加载失败：system/message requires a protected first surface head」打不开）：直接读盘修复
        try {
          const persistence = ctx.get?.('sessionPersistence') ?? ctx.sessionPersistence
          try {
            const agent = ctx.get?.('agents')?.get?.(sessionId)
            if (isAgentBusy(agent)) return { ok: false, error: { code: 'BUSY', message: '会话正在运行或维护中，不能离线修复' } }
          } catch { /* 忽略 */ }

          let file
          try {
            const snapshot = await persistence?.stat?.(sessionId)
            if (typeof snapshot?.location?.path === 'string') file = snapshot.location.path
          } catch { /* 忽略 */ }
          if (typeof file !== 'string' || file === '') {
            try {
              const listed = await persistence?.list?.()
              const hit = Array.isArray(listed) ? listed.find(item => item?.header?.id === sessionId) : undefined
              if (typeof hit?.location?.path === 'string') file = hit.location.path
            } catch { /* 忽略 */ }
          }
          if (typeof file !== 'string' || file === '' || !fs.existsSync(file)) {
            return { ok: false, error: { code: 'NO_FILE', message: '找不到这个会话的 JSONL 日志文件，无法进行离线修复' } }
          }

          let frames, header, events
          try {
            frames = decodeFrames(file)
            header = JSON.parse(frames[0].rows[0])
            events = frames.slice(1).flatMap(f => f.rows).filter(Boolean).map(r => JSON.parse(r))
          } catch (error) {
            return { ok: false, error: { code: 'READ_FAILED', message: `读取日志失败：${String(error?.message ?? error)}` } }
          }
          if (header?.id !== sessionId) {
            return { ok: false, error: { code: 'MISMATCH', message: '日志文件 header 里的会话 id 与请求不一致，拒绝修复' } }
          }

          const fixed = repairOrphanBeforeHead(events)
          if (fixed.ok !== true) return { ok: false, error: { code: fixed.code, message: fixed.reason } }

          // 若 tracker 里残留着旧写句柄，先安全关闭释放租约再重写
          const writers = persistence?.tracker?.writers
          const staleHandle = writers instanceof Map ? writers.get(sessionId) : undefined
          if (staleHandle) {
            try { await staleHandle.close?.() } catch (error) {
              return { ok: false, error: { code: 'HANDLE_CLOSE_FAILED', message: `关闭残留写句柄失败，已中止：${String(error?.message ?? error)}` } }
            }
            releaseClosedHandleClaim(persistence.tracker, sessionId, staleHandle)
          }

          // 先备份到 $DSH_HOME/ctx-editor/backups/（放在会话目录之外，避免被 DSH 日志扫描误读）
          const backupDir = path.join(storeDir(), '..', 'backups')
          const backupFile = path.join(backupDir, `${String(sessionId).replace(/[^\w.-]/g, '_')}-${Date.now()}.jsonl.zstd`)
          try {
            fs.mkdirSync(backupDir, { recursive: true })
            fs.copyFileSync(file, backupFile)
          } catch (error) {
            return { ok: false, error: { code: 'BACKUP_FAILED', message: `备份原日志失败，未做任何改动：${String(error?.message ?? error)}` } }
          }

          const written = rewriteLogFile(file, fixed.events, { expectBefore: events.length })
          if (written.ok !== true) {
            return { ok: false, error: { code: 'DISK_FAILED', message: `修复写盘失败（原日志未动，备份在 ${backupFile}）：${written.reason}` } }
          }

          try { persistence?.coldLogMemo?.delete?.(sessionId) } catch { /* 忽略 */ }
          try { if (persistence?.listedHeaders instanceof Map) persistence.listedHeaders.clear() } catch { /* 忽略 */ }
          try { await dropProjectionCache(ctx, sessionId, file) } catch { /* 忽略 */ }

          return {
            ok: true,
            value: {
              repaired: true,
              live: false,
              movedCount: fixed.movedCount,
              remainingEvents: fixed.events.length,
              bytes: written.bytes,
              backup: backupFile,
            },
          }
        } catch (error) {
          return { ok: false, error: { code: 'INTERNAL', message: String(error?.message ?? error) } }
        }
      })
    },

    async reset(sessionId, messageId) {
      return withSessionLock(sessionId, async () => {
        const session = live(sessionId)
        if (session === undefined) return { ok: false, error: { code: 'NO_SESSION', message: '会话未打开' } }

        const table = tableOf(session)
        const file = await fileOf(session)
        const diskMap = diskOriginalContents(file)

        if (messageId !== undefined && messageId !== null) {
          const id = String(messageId)
          const rule = table.get(id)
          if (rule === undefined) return { ok: false, error: { code: 'NOT_EDITED', message: '这条消息没有可还原的修改' } }
          const next = new Map(table)
          next.delete(id)
          try { commitRules(session, next) } catch (error) {
            return { ok: false, error: { code: 'RULES_WRITE_FAILED', message: `写入规则失败，未改动：${String(error?.message ?? error)}` } }
          }
          const contentMap = new Map()
          const original = rule.kind === 'edit' && Array.isArray(rule.originalContent)
            ? rule.originalContent
            : diskMap.get(id)
          if (Array.isArray(original)) contentMap.set(id, original)
          restoreInMemoryContents(session, new Set([id]), contentMap)
          resetDerivedCache(session)
          clearProjectedMessagesCache(session)
          invalidateProjectionCells(ctx, session)
          return { ok: true, value: { cleared: 1, messageId: id, applied: 'memory' } }
        }

        const cleared = table.size
        try { commitRules(session, new Map()) } catch (error) {
          return { ok: false, error: { code: 'RULES_WRITE_FAILED', message: `写入规则失败，未改动：${String(error?.message ?? error)}` } }
        }
        // 把所有内存中被编辑过的内容恢复为磁盘原文（或规则记录的原文）
        const restoreMap = new Map(diskMap)
        for (const [id, rule] of table) {
          if (!restoreMap.has(id) && rule.kind === 'edit' && Array.isArray(rule.originalContent)) {
            restoreMap.set(id, rule.originalContent)
          }
        }
        restoreInMemoryContents(session, new Set(restoreMap.keys()), restoreMap)
        resetDerivedCache(session)
        clearProjectedMessagesCache(session)
        invalidateProjectionCells(ctx, session)
        return { ok: true, value: { cleared, applied: 'memory' } }
      })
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

      // 会话正忙时绝不碰：包括 phase.kind='maintenance' 维护与 compaction 进行中
      const busyBefore = busyReason(session)
      if (busyBefore !== null) return { ok: false, error: { code: 'BUSY', message: busyBefore } }

      // 先把内存里还没落盘的事件刷完；刷盘失败绝不覆盖磁盘
      try {
        await ctx.sessions.flush?.(session)
      } catch (error) {
        return { ok: false, error: { code: 'FLUSH_FAILED', message: `刷盘失败，已中止删除以保护未落盘数据：${String(error?.message ?? error)}` } }
      }

      // await 之后重新检查忙碌状态（flush 期间可能开始了新一轮或维护）
      const busyAfter = busyReason(session)
      if (busyAfter !== null) return { ok: false, error: { code: 'BUSY', message: busyAfter } }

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
        return { ok: false, error: { code: 'NO_FILE', message: '找不到会话的 JSONL 日志文件（非文件存储后端不支持改写磁盘）' } }
      }

      // 磁盘日志必须保留原文：被编辑过的消息写回磁盘前换成磁盘原文 / originalContent
      let diskEvents = plan.events
      try {
        const table = tableOf(session)
        const diskMap = diskOriginalContents(file)
        if ([...table.values()].some(rule => rule.kind === 'edit')) {
          diskEvents = plan.events.map(event => {
            const id = messageIdOf(event)
            if (id === undefined) return event
            const rule = table.get(id)
            if (rule?.kind !== 'edit') return event
            const original = diskMap.get(id) ?? rule.originalContent
            return Array.isArray(original) ? rebuildEvent(event, original) : event
          })
        }
      } catch { /* 退化为原数组（正常路径不会走这里） */ }

      // 落盘前关掉旧写句柄，避免它在 rename 后才写进来；关失败绝不继续写盘
      const persistence = ctx.get?.('sessionPersistence')
      const oldHandle = session.data?.handle
      let closedOld = false
      if (oldHandle !== undefined && oldHandle !== null) {
        try {
          await oldHandle.close?.()
          closedOld = true
        } catch (error) {
          return { ok: false, error: { code: 'HANDLE_CLOSE_FAILED', message: `关闭旧写句柄失败，已中止写入（磁盘与内存均未改动）：${String(error?.message ?? error)}` } }
        }
        releaseClosedHandleClaim(persistence?.tracker, session.id, oldHandle)
      }

      const written = rewriteLogFile(file, diskEvents, { expectBefore: events.length })
      if (written.ok !== true) {
        // 磁盘没写成 → 内存一点没动，尽力恢复原写句柄
        if (closedOld) {
          try { await rebindWriter(ctx, session, events.length, true) } catch { /* 尽力恢复 */ }
        }
        return { ok: false, error: { code: 'DISK_FAILED', message: `写磁盘失败（内存未改动）：${written.reason}` } }
      }

      // ---------- ② 内存（保留编辑后的内容） ----------
      const frozen = Object.freeze(plan.events.map(event => Object.freeze(event)))
      try {
        if (Array.isArray(session.log)) refillEvents(session.log, frozen)
        const dataEvents = session.data?.events
        if (Array.isArray(dataEvents) && dataEvents !== session.log) refillEvents(dataEvents, frozen)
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

      // ---------- ④ 重新绑定写句柄（失败绝不假报成功） ----------
      const rebound = closedOld
        ? await rebindWriter(ctx, session, frozen.length, true)
        : { rebound: false, hadHandle: false, reason: '会话原本没有写句柄' }

      // ---------- ⑤ 清掉磁盘上的投影检查点 ----------
      let projectionCache = []
      try { projectionCache = await dropProjectionCache(ctx, session.id, file) } catch { /* 忽略 */ }

      if (rebound.hadHandle === true && rebound.rebound !== true) {
        return {
          ok: false,
          error: {
            code: 'WRITER_REBIND_FAILED',
            message: `日志已改写，但恢复会话写句柄失败（${String(rebound.reason ?? '未知原因')}）。后续消息可能无法写入磁盘，请重启 DSH 后再继续。`,
          },
          value: {
            deletedEvents: plan.deletedSeqs.length,
            remainingEvents: frozen.length,
            bytes: written.bytes,
            writer: rebound,
          },
        }
      }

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
      return withSessionLock(sessionId, async () => {
        const wanted = (Array.isArray(turns) ? turns : []).map(Number)
        const targetSeqs = Array.isArray(options?.targetSeqs) ? options.targetSeqs.map(Number) : []
        if (wanted.length === 0 && targetSeqs.length === 0) return { ok: false, error: { code: 'EMPTY', message: '没有指定要删除的轮次' } }
        const purge = options?.purge === true
        let remainingTurns = null
        let resolvedTurns = wanted
        const result = await this.commitDeletionAndMaybeRemove(sessionId, events => {
          let list = wanted
          if (targetSeqs.length > 0) {
            const resolved = turnsAtSeqs(events, targetSeqs)
            if (resolved.ok !== true) return resolved
            list = resolved.turns
          }
          const plan = purge ? planPurgeDeletion(events, list) : planTurnDeletion(events, list)
          if (plan.ok === true) { resolvedTurns = list; remainingTurns = plan.turnMap.size }
          return plan
        })
        if (result.ok === true) {
          result.value.deletedTurns = resolvedTurns
          result.value.remainingTurns = remainingTurns
          result.value.purge = purge
        }
        return result
      })
    },

    /**
     * 删除这一轮的思考块 / 回复 / 工具与结果 / 轮次骨架，只保留该轮真人提问。
     * @param {{ turns?: number[], messageIds?: string[], targetSeqs?: number[] }} target
     */
    async deletePromptOnly(sessionId, target) {
      return withSessionLock(sessionId, async () => {
        const turns = (Array.isArray(target?.turns) ? target.turns : []).map(Number)
        const messageIds = Array.isArray(target?.messageIds) ? target.messageIds.map(String) : []
        const targetSeqs = Array.isArray(target?.targetSeqs) ? target.targetSeqs.map(Number) : []
        if (turns.length === 0 && messageIds.length === 0 && targetSeqs.length === 0) {
          return { ok: false, error: { code: 'EMPTY', message: '没有指定要删除的轮次' } }
        }
        let remainingTurns = null
        let resolvedList = null
        const result = await this.commitDeletionAndMaybeRemove(sessionId, logEvents => {
          // 在锁内、flush 后基于最新日志解析目标轮次（避免 TOCTOU 删错轮）
          const { regions } = turnRegions(logEvents)
          const wanted = new Set(turns)
          for (const seq of targetSeqs) {
            const resolved = turnsAtSeqs(logEvents, [seq])
            if (resolved.ok === true) for (const t of resolved.turns) wanted.add(t)
          }
          for (const key of messageIds) {
            for (const event of logEvents) {
              if (messageIdOf(event) !== key) continue
              const region = regions.find(candidate => event.seq >= candidate.start && event.seq <= candidate.end)
              if (region !== undefined) wanted.add(region.turn)
            }
          }
          const list = [...wanted].filter(Number.isFinite).sort((a, b) => a - b)
          if (list.length === 0) return { ok: false, code: 'EMPTY', reason: '找不到目标消息所在的轮次（可能已删除），请刷新后重试' }
          const plan = planKeepPromptDeletion(logEvents, list)
          if (plan.ok === true) { resolvedList = list; remainingTurns = plan.turnMap.size }
          return plan
        })
        if (result.ok === true) {
          result.value.deletedTurns = resolvedList
          result.value.remainingTurns = remainingTurns
          result.value.keepPrompt = true
        }
        return result
      })
    },

    /**
     * 局部删除：只删某轮的「模型思考块」或「用户信息」，保留轮次骨架。
     * @param {'model'|'user'} kind
     */
    async deletePartial(sessionId, kind, target) {
      return withSessionLock(sessionId, async () => {
        const options = {
          kind,
          turns: (Array.isArray(target?.turns) ? target.turns : []).map(Number),
          messageIds: Array.isArray(target?.messageIds) ? target.messageIds.map(String) : [],
          targetSeqs: Array.isArray(target?.targetSeqs) ? target.targetSeqs.map(Number) : [],
        }
        if (options.turns.length === 0 && options.messageIds.length === 0 && options.targetSeqs.length === 0) {
          return { ok: false, error: { code: 'EMPTY', message: '没有指定要删除的目标' } }
        }
        const result = await this.commitDeletionAndMaybeRemove(sessionId, events => {
          let perCall = options
          if (options.targetSeqs.length > 0) {
            const resolved = turnsAtSeqs(events, options.targetSeqs)
            if (resolved.ok !== true) return resolved
            perCall = { ...options, turns: [...new Set([...options.turns, ...resolved.turns])] }
          }
          return planPartialDeletion(events, perCall)
        })
        if (result.ok === true) result.value.kind = kind
        return result
      })
    },

    /**
     * 会话右键「删除会话」：把这个会话在 DSH 里的全部痕迹清掉（不可恢复）。
     *
     * 和归档不同，归档只是把 id 放进隐藏集合；这里会真正删掉日志、投影缓存、
     * 工作区引用、归档/置顶记录和本插件的规则文件。
     * 支持已打开（live）和未打开（cold）两种会话；正在运行的先按正常取消
     * 流程停下来，停不干净就拒绝，不会强拆运行中的 agent。
     */
    async deleteSession(sessionId) {
      const id = String(sessionId ?? '')
      if (!isSafeSessionId(id)) {
        return { ok: false, error: { code: 'BAD_REQUEST', message: '非法的会话 ID' } }
      }
      return withSessionLock(id, async () => {
        try {
          const persistence = ctx.get?.('sessionPersistence') ?? ctx.sessionPersistence
          const liveSession = live(id)

          // ① 会话正在运行或维护：先取消并等它收尾
          let agent
          try { agent = ctx.get?.('agents')?.get?.(id) } catch { agent = undefined }
          if (isAgentBusy(agent)) {
            try { agent.cancel?.({ kind: 'user' }) } catch { /* 下面统一判定 */ }
            const stopped = await waitAgentIdle(agent, 15000)
            let after
            try { after = ctx.get?.('agents')?.get?.(id) } catch { after = undefined }
            if (!stopped || isAgentBusy(after)) {
              return { ok: false, error: { code: 'BUSY', message: '会话仍在运行，未能停止，请稍后再删' } }
            }
          }

          // ② 已打开的会话：确认有 JSONL 文件可删，再走正常关闭流程
          if (liveSession !== undefined) {
            let file
            try {
              const snapshot = await persistence?.stat?.(id)
              if (typeof snapshot?.location?.path === 'string') file = snapshot.location.path
            } catch { /* 忽略 */ }
            if (typeof file !== 'string' || file === '') {
              return { ok: false, error: { code: 'UNSUPPORTED_STORAGE', message: '当前存储后端不是 JSONL 文件存储，为避免重启后数据复活已拒绝删除会话' } }
            }
            const removed = await removeSessionData(ctx, liveSession, file)
            if (removed?.ok !== true) {
              return { ok: false, error: { code: 'BUSY', message: removed?.reason ?? '会话未能删除' } }
            }
            return { ok: true, value: { sessionId: id, live: true, notes: removed.notes } }
          }

          // ③ 未打开的冷会话：直接从磁盘和各个索引里清掉
          let snapshot
          try {
            snapshot = await persistence?.stat?.(id)
          } catch (error) {
            return { ok: false, error: { code: 'IO', message: `读取会话信息失败: ${String(error?.message ?? error)}` } }
          }
          if (snapshot === undefined || snapshot === null) {
            return { ok: false, error: { code: 'NOT_FOUND', message: '找不到这个会话' } }
          }
          let file = typeof snapshot?.location?.path === 'string' ? snapshot.location.path : undefined
          if (file === undefined) {
            try {
              const listed = await persistence?.list?.()
              const hit = Array.isArray(listed) ? listed.find(item => item?.header?.id === id) : undefined
              if (typeof hit?.location?.path === 'string') file = hit.location.path
            } catch { /* 忽略 */ }
          }
          if (file === undefined) {
            return { ok: false, error: { code: 'UNSUPPORTED_STORAGE', message: '找不到这个会话的 JSONL 日志文件；非 JSONL 存储后端不支持删除磁盘日志' } }
          }
          const removed = await removeColdSessionData(ctx, id, file)
          if (removed.ok !== true) return removed
          return { ok: true, value: { sessionId: id, live: false, notes: removed.notes } }
        } catch (error) {
          return { ok: false, error: { code: 'INTERNAL', message: String(error?.message ?? error) } }
        }
      })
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
      if (patchSession(session, ctx)) {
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
        const { op, sessionId, messageId, text, turns, kind, messageIds, targetSeqs } = body ?? {}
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
              if (typeof text !== 'string') return json({ ok: false, error: { code: 'BAD_REQUEST', message: 'text 必须是字符串' } }, 400)
              return json(await editor.edit(sessionId, String(messageId), text))
            case 'hide':
              return json(await editor.setHidden(sessionId, String(messageId), true))
            case 'show':
              return json(await editor.setHidden(sessionId, String(messageId), false))
            case 'reset':
              return json(await editor.reset(sessionId))
            case 'repairHead':
              return json(await editor.repairHead(sessionId))
            case 'resetMessage':
              return json(await editor.reset(sessionId, String(messageId)))
            case 'listTurns':
              return json(editor.listTurns(sessionId))
            case 'deleteTurns':
              return json(await editor.deleteTurns(sessionId, turns, { purge: body?.purge === true, targetSeqs }))
            case 'deletePartial':
              return json(await editor.deletePartial(sessionId, kind, { turns, messageIds, targetSeqs }))
            case 'deletePromptOnly':
              return json(await editor.deletePromptOnly(sessionId, { turns, messageIds }))
            case 'deleteSession':
              return json(await editor.deleteSession(sessionId))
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
