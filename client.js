/** 上下文编辑器 — Client 半。
 *
 * 在原生消息操作行里加入「编辑」「隐藏」两个按钮。按钮绘制规格完全沿用
 * 原生 MessageIconActions：28px 方钮、6px 内边距、15px 图标、
 * label-tertiary 静止色、hover 时 interactive-bg-hover + label-secondary。
 *
 * 数据走 Host 的 /api/ctx-editor 路由。
 *
 * @module @local/ctx-editor
 */

// 整个客户端脚本包在 IIFE 里：包里只在函数作用域声明常量。
// 若把 const 放在顶层，脚本被再次执行（HMR 重新加载）时会触发
// "Identifier ... has already been declared"，脚本还没走到
// __ModuleLoader__.load 就失败，表现为 "loaded without registering"。
;(() => {
const ENDPOINT = '/api/ctx-editor'
const NS = 'ctx-editor'

const TEXT = {
  zh: {
    edit: '编辑',
    hide: '隐藏（不发送给模型）',
    show: '取消隐藏',
    save: '保存',
    cancel: '取消',
    title: '编辑这条上下文',
    hint: '保存后模型看到的是修改后的内容；原始记录不变，可随时恢复。',
    failed: '操作失败',
    readonly: '工具返回的内容不支持编辑',
    deleteModel: '删除这一轮的思考与骨架（保留提问）',
    deleteUser: '删除用户信息',
    deleteModelShort: '删除这一轮的思考与骨架',
    deleteModelTitle: '删除这一轮的思考与骨架（保留提问）',
    deleteModelHint: '这一轮的思考块、回复、工具调用与结果、轮次骨架（含轮次状态条）会从会话日志里真正删掉，之后不可恢复。你的提问会保留，仍显示在对话里、下一轮模型也仍能看到。',
    deleteUserTitle: '删除用户信息',
    deleteUserHint: '这一条用户提问会从会话日志里真正删掉，之后不可恢复。模型回复保留。',
    deleteConfirm: '删除',
    deleted: '已删除',
    purgeTurn: '彻底删除这一轮',
    purgeTitle: '彻底删除这一轮',
    purgeHint: '这一轮的提问、回复、骨架、提示注入，以及只服务于这一轮的辅助记录，都会从会话日志里删掉，之后不可恢复。后面的轮次号会重排。',
    purgeConfirm: '彻底删除',
  },
  en: {
    edit: 'Edit',
    hide: 'Hide from model',
    show: 'Show again',
    save: 'Save',
    cancel: 'Cancel',
    title: 'Edit this context entry',
    hint: 'The model sees the edited text. The original record stays untouched.',
    failed: 'Action failed',
    readonly: 'Tool output is not editable',
    deleteModel: 'Delete this turn\u2019s thinking and skeleton (keep prompt)',
    deleteUser: 'Delete user message',
    deleteModelShort: 'Delete this turn\u2019s thinking and skeleton',
    deleteModelTitle: 'Delete this turn\u2019s thinking and skeleton (keep prompt)',
    deleteModelHint: 'This turn\u2019s reasoning, replies, tool calls and results, and turn skeleton (including the turn status row) are physically removed from the session log. This cannot be undone. Your prompt stays visible here and the model still sees it in the next turn.',
    deleteUserTitle: 'Delete user message',
    deleteUserHint: 'This user prompt is physically removed from the session log. This cannot be undone. The model reply stays.',
    deleteConfirm: 'Delete',
    deleted: 'Deleted',
    purgeTurn: 'Purge this turn',
    purgeTitle: 'Purge this turn',
    purgeHint: 'This turn\u2019s prompt, replies, skeleton, injected context and auxiliary records that serve only this turn are removed from the session log. This cannot be undone. Later turn numbers shift down.',
    purgeConfirm: 'Purge',
  },
}

function pickLang() {
  try {
    return String(document.documentElement.lang ?? navigator.language ?? 'en').toLowerCase().startsWith('zh') ? 'zh' : 'en'
  } catch {
    return 'en'
  }
}

async function callHost(body) {
  const response = await fetch(ENDPOINT, {
    method: 'POST',
    cache: 'no-store',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return await response.json()
}

/** 与原生 MessageIconActions 完全一致的按钮度量。 */
const ACTION_BUTTON = {
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  width: 'calc(28px + var(--dsh-content-font-delta, 0px))',
  height: 'calc(28px + var(--dsh-content-font-delta, 0px))',
  padding: '6px',
  border: 'none',
  borderRadius: 'var(--dsw-radius-sm)',
  background: 'transparent',
  color: 'var(--dsw-alias-label-tertiary)',
  cursor: 'pointer',
}

const ACTION_ICON = {
  width: 'calc(15px + var(--dsh-content-font-delta, 0px))',
  height: 'calc(15px + var(--dsh-content-font-delta, 0px))',
  display: 'block',
}

const SVG_BASE = {
  viewBox: '0 0 16 16',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.4,
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
  'aria-hidden': true,
}

const EDIT_PATH = 'M10.4 2.4l3.2 3.2L5.2 14H2v-3.2z'
const TRASH_PATH = 'M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.2a1 1 0 001 .9h3.8a1 1 0 001-.9l.6-8.2'
const EYE_OFF_PATH = 'M2 2l12 12M6.4 6.5a2.6 2.6 0 003.3 3.3M4.3 4.4C2.9 5.4 1.8 6.7 1.1 8c1.4 2.6 4 4.4 7 4.4 1.1 0 2.2-.3 3.2-.8M7.3 3.7c.2 0 .5-.1.7-.1 3 0 5.6 1.8 7 4.4-.6 1-1.3 2-2.2 2.7'
const EYE_PATH = 'M1.1 8C2.5 5.4 5.1 3.6 8.1 3.6S13.7 5.4 15.1 8c-1.4 2.6-4 4.4-7 4.4S2.5 10.6 1.1 8z'

window.__ModuleLoader__.load({
  id: '@local/ctx-editor',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    function openEditor({ sessionId, messageId, text, onDone }) {
      const t = key => (TEXT[pickLang()][key] ?? key)

      const overlay = document.createElement('div')
      overlay.style.cssText = 'position:fixed;inset:0;z-index:99999;display:flex;align-items:center;justify-content:center;background:var(--dsw-alias-bg-mask-2,rgba(0,0,0,.35))'

      const panel = document.createElement('div')
      panel.style.cssText = [
        'width:min(640px,92vw)', 'max-height:80vh', 'display:flex', 'flex-direction:column', 'gap:12px',
        'padding:16px', 'box-sizing:border-box',
        'background:var(--dsw-alias-bg-layer-1,#fff)',
        'border:1px solid var(--dsw-alias-border-l2,#ddd)',
        'border-radius:var(--dsw-radius-lg,12px)',
        'box-shadow:var(--dsw-shadow-lv2,0 8px 32px rgba(0,0,0,.18))',
        'color:var(--dsw-alias-label-primary,#111)',
        'font-family:var(--dsw-font-family,system-ui)',
        'font-size:14px',
      ].join(';')

      const title = document.createElement('div')
      title.textContent = t('title')
      title.style.cssText = 'font-weight:600;font-size:15px'

      const hint = document.createElement('div')
      hint.textContent = t('hint')
      hint.style.cssText = 'font-size:12px;line-height:1.5;color:var(--dsw-alias-label-tertiary)'

      const area = document.createElement('textarea')
      area.value = text
      area.style.cssText = [
        'width:100%', 'min-height:220px', 'resize:vertical', 'box-sizing:border-box',
        'padding:10px', 'font:inherit', 'line-height:1.6', 'outline:none',
        'background:var(--dsw-alias-bg-layer-2,#f6f6f6)',
        'border:1px solid var(--dsw-alias-border-l2,#ddd)',
        'border-radius:var(--dsw-radius-sm,6px)',
        'color:inherit',
      ].join(';')

      const row = document.createElement('div')
      row.style.cssText = 'display:flex;justify-content:flex-end;gap:8px'

      const mkButton = (label, primary) => {
        const node = document.createElement('button')
        node.type = 'button'
        node.textContent = label
        // 保存按钮用实色底 + 深色字：主题的 on-color 变量在当前主题下解析不出来，
        // 会变成白底白字。这里改为显式配色，不再依赖主题变量。
        node.style.cssText = [
          'padding:6px 14px', 'font:inherit', 'font-size:13px', 'cursor:pointer',
          'border-radius:var(--dsw-radius-sm,6px)',
          primary
            ? 'border:none;background:#e8eaed;color:#111'
            : 'border:1px solid var(--dsw-alias-border-l2,#ddd);background:transparent;color:inherit',
        ].join(';')
        return node
      }

      const cancel = mkButton(t('cancel'), false)
      const save = mkButton(t('save'), true)
      // 悬停反馈：主按钮压暗一点，文字仍保持深色
      save.onmouseenter = () => { save.style.background = '#dfe1e5' }
      save.onmouseleave = () => { save.style.background = '#e8eaed' }

      const onKey = event => { if (event.key === 'Escape') close() }
      const close = () => {
        document.removeEventListener('keydown', onKey)
        overlay.remove()
      }
      cancel.onclick = close
      save.onclick = async () => {
        save.disabled = true
        try {
          const result = await callHost({ op: 'edit', sessionId, messageId, text: area.value })
          if (result.ok !== true) throw new Error(result.error?.message ?? t('failed'))
          close()
          onDone?.(result.value ?? null)
        } catch (error) {
          hint.textContent = `${t('failed')}: ${String(error?.message ?? error)}`
          hint.style.color = '#d33'
          save.disabled = false
        }
      }
      overlay.addEventListener('click', event => { if (event.target === overlay) close() })
      document.addEventListener('keydown', onKey)

      row.append(cancel, save)
      panel.append(title, hint, area, row)
      overlay.append(panel)
      document.body.append(overlay)
      area.focus()
      area.setSelectionRange(area.value.length, area.value.length)
    }

    const cache = new Map()
    const turnsCache = new Map()

    async function nodesOf(sessionId, force = false) {
      const hit = cache.get(sessionId)
      if (!force && hit !== undefined && Date.now() - hit.at < 1000) return hit.nodes
      try {
        const result = await callHost({ op: 'list', sessionId })
        const nodes = result.ok === true ? result.value.nodes : []
        cache.set(sessionId, { at: Date.now(), nodes })
        return nodes
      } catch {
        return hit?.nodes ?? []
      }
    }

    /** 轮次清单短缓存：turnTail 每个关闭轮都会问一次，避免 N 次请求。 */
    async function turnsOf(sessionId, force = false) {
      const hit = turnsCache.get(sessionId)
      if (!force && hit !== undefined && Date.now() - hit.at < 2000) return hit.turns
      try {
        const result = await callHost({ op: 'listTurns', sessionId })
        const turns = result?.ok === true ? (result.value?.turns ?? []) : []
        turnsCache.set(sessionId, { at: Date.now(), turns })
        return turns
      } catch {
        return hit?.turns ?? []
      }
    }

    function iconSvg(path) {
      return h('svg', { ...SVG_BASE, style: ACTION_ICON }, h('path', { d: path }))
    }

    /** 通用浮层：一块面板 + 确认框，删除轮次用。 */
    function openConfirm({ titleText, hintText, confirmText, onConfirm }) {
      const t = key => (TEXT[pickLang()][key] ?? key)
      const overlay = document.createElement('div')
      overlay.style.cssText = 'position:fixed;inset:0;z-index:99999;display:flex;align-items:center;justify-content:center;background:var(--dsw-alias-bg-mask-2,rgba(0,0,0,.35))'

      const panel = document.createElement('div')
      panel.style.cssText = [
        'width:min(440px,92vw)', 'display:flex', 'flex-direction:column', 'gap:14px',
        'padding:18px', 'box-sizing:border-box',
        'background:var(--dsw-alias-bg-layer-1,#fff)',
        'border:1px solid var(--dsw-alias-border-l2,#ddd)',
        'border-radius:var(--dsw-radius-lg,12px)',
        'box-shadow:var(--dsw-shadow-lv2,0 8px 32px rgba(0,0,0,.18))',
        'color:var(--dsw-alias-label-primary,#111)',
        'font-family:var(--dsw-font-family,system-ui)',
        'font-size:14px',
      ].join(';')

      const title = document.createElement('div')
      title.textContent = titleText
      title.style.cssText = 'font-weight:600;font-size:15px'

      const hint = document.createElement('div')
      hint.textContent = hintText
      hint.style.cssText = 'font-size:12px;line-height:1.6;color:var(--dsw-alias-label-tertiary)'

      const row = document.createElement('div')
      row.style.cssText = 'display:flex;justify-content:flex-end;gap:8px'

      const mk = (label, primary) => {
        const node = document.createElement('button')
        node.type = 'button'
        node.textContent = label
        node.style.cssText = [
          'padding:6px 14px', 'font:inherit', 'font-size:13px', 'cursor:pointer',
          'border-radius:var(--dsw-radius-sm,6px)',
          primary
            ? 'border:none;background:#e8eaed;color:#111'
            : 'border:1px solid var(--dsw-alias-border-l2,#ddd);background:transparent;color:inherit',
        ].join(';')
        return node
      }

      const onKey = event => { if (event.key === 'Escape') close() }
      const close = () => {
        document.removeEventListener('keydown', onKey)
        overlay.remove()
      }

      const cancel = mk(t('cancel'), false)
      cancel.onclick = close
      const confirm = mk(confirmText, true)
      confirm.onmouseenter = () => { confirm.style.background = '#dfe1e5' }
      confirm.onmouseleave = () => { confirm.style.background = '#e8eaed' }
      confirm.onclick = async () => {
        confirm.disabled = true
        cancel.disabled = true
        try {
          await onConfirm()
          close()
        } catch (error) {
          hint.textContent = `${t('failed')}: ${String(error?.message ?? error)}`
          confirm.disabled = false
          cancel.disabled = false
        }
      }

      overlay.addEventListener('click', event => { if (event.target === overlay) close() })
      document.addEventListener('keydown', onKey)
      row.append(cancel, confirm)
      panel.append(title, hint, row)
      overlay.append(panel)
      document.body.append(overlay)
      confirm.focus()
    }

    /** 在页面右下角弹一条短暂提示，告诉用户改动生效范围。 */
    function hintAfterSave(text) {
      const tip = document.createElement('div')
      tip.textContent = `上下文已更新 ${text}`
      tip.style.cssText = [
        'position:fixed', 'right:24px', 'bottom:24px', 'z-index:99999',
        'padding:10px 14px', 'border-radius:8px', 'font-size:13px',
        'background:var(--dsw-alias-bg-layer-3,#2a2a2a)',
        'color:var(--dsw-alias-label-primary,#fff)',
        'box-shadow:0 6px 24px rgba(0,0,0,.28)',
        'pointer-events:none', 'opacity:0', 'transition:opacity 160ms ease',
      ].join(';')
      document.body.append(tip)
      requestAnimationFrame(() => { tip.style.opacity = '1' })
      setTimeout(() => {
        tip.style.opacity = '0'
        setTimeout(() => { tip.remove() }, 200)
      }, 2600)
    }

    /**
     * 直接把这条事件的新内容写进客户端的事件窗口，触发重绘。
     * 客户端读的是自己的 eventSource 副本（Host 改内存不会通知它），
     * 这里按 seq 找到对应事件、重建内容块，再整窗 replace。
     * @returns {boolean} 是否成功（失败时调用方退回 resync）
     */
    function patchClientEvent(sessionsService, sessionId, seq, newContent) {
      try {
        const binding = sessionsService?.binding?.(sessionId)
        const source = binding?.eventSource
        if (source === undefined || typeof source.getSnapshot !== 'function') return false
        const snapshot = source.getSnapshot()
        const entries = snapshot?.entries
        if (!Array.isArray(entries)) return false
        let changed = false
        const next = entries.map(entry => {
          if (entry?.type !== 'event') return entry
          const ev = entry.event
          if (ev?.seq !== seq) return entry
          // 与 Host 端 rebuildEvent 相同的规则：user/message 用 data.content，其它用 data.message.content
          if (ev.type === 'user/message') {
            changed = true
            return { ...entry, event: { ...ev, data: { ...ev.data, content: newContent } } }
          }
          if (ev?.data?.message !== undefined) {
            changed = true
            return { ...entry, event: { ...ev, data: { ...ev.data, message: { ...ev.data.message, content: newContent } } } }
          }
          return entry
        })
        if (!changed) return false
        if (typeof source.replace !== 'function') return false
        source.replace(next, snapshot.hasMore === true)
        return true
      } catch (error) {
        console.warn('[ctx-editor] patchClientEvent failed', error)
        return false
      }
    }

    /** 内容块：只替换 text 块，保留 reasoning / tool-call 块。与 Host 的 rebuildContent 同样规则。 */
    function rebuildClientContent(oldContent, text) {
      const blocks = []
      let replaced = false
      for (const block of oldContent ?? []) {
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

    /**
     * 编辑保存后的界面刷新。
     *
     * DSH 0.3 起，客户端事件窗口由 session.change 增量驱动，公开的
     * `SessionEventSource.replace` 已经不再是可靠入口；而 `Session.resync()`
     * 是 0.3 类型声明里的正式方法，会重新向 Host 拉取当前窗口。
     * Host 内存里已经换成了新内容，所以 resync 拿到的就是改后的文本。
     * 因此这里先走 resync，只有在拿不到 resync 时才退回直改窗口。
     *
     * @returns {boolean} 是否已触发刷新
     */
    function refreshClientView(sessionsService, sessionId, seq, text) {
      try {
        const binding = sessionsService?.binding?.(sessionId)
        const session = binding?.session
        if (typeof session?.resync === 'function') {
          void session.resync().catch(error => {
            console.warn('[ctx-editor] resync failed', error)
          })
          return true
        }
        // 退回：直改客户端事件窗口（旧版 DSH 的路径）
        if (binding?.eventSource !== undefined) {
          return patchClientEvent(sessionsService, sessionId, seq, text)
        }
        return false
      } catch (error) {
        console.warn('[ctx-editor] refreshClientView failed', error)
        return false
      }
    }

    /**
     * 删轮次之后的界面刷新：事件总数变了，只能整窗重拉。
     * resync 走的是 Host 当前的会话窗口，删完正好拿到新日志。
     */
    async function refreshAfterDelete(sessionsService, sessionId) {
      cache.clear()
      turnsCache.clear()
      try {
        const session = sessionsService?.binding?.(sessionId)?.session
        if (typeof session?.resync === 'function') await session.resync()
      } catch (error) {
        console.warn('[ctx-editor] resync after delete failed', error)
      }
      try {
        await sessionsService?.refreshProjections?.(sessionId)
      } catch { /* 拿不到就算了 */ }
    }

    /**
     * 删光之后整个会话已经被 Host 摘掉：清掉这个会话在本地的草稿/面板状态，
     * 然后刷新页面回到会话列表（当前会话已经不存在，留在旧视图里只会假死）。
     */
    function afterSessionRemoved(sessionId) {
      for (const key of [
        `dsh.conversation.${sessionId}`,
        `dsh.sidebar-right.v1.${sessionId}`,
        `dsh.composer-draft-attachments-unloaded.${sessionId}`,
      ]) {
        try { localStorage.removeItem(key) } catch { /* 忽略 */ }
      }
      hintAfterSave('（会话已删空，正在返回会话列表…）')
      setTimeout(() => {
        try { window.location.reload() } catch { /* 忽略 */ }
      }, 400)
    }

    /**
     * turnTail 上的备用删除入口。
     *
     * 正常轮次在消息操作行里有删除小图标；但失败/中止的重试轮没有最终
     * 助手消息（也没有真人用户消息），assistant-actions/user-actions 都不会
     * 渲染。这类轮只有 turn-process 等骨架行，只能从轮次尾部删。
     *
     * 这里的操作是「彻底删除这一轮」：整轮（提问、回复、骨架、注入）连同
     * 只服务于这一轮的辅助记录一起删，才能真正让界面上的「已停止」
     * 「已完成分析」等行消失。只在没有带正文的最终助手消息时出现；
     * 正常轮次操作行里已有删除图标，不重复。
     */
    function TurnTailDelete(props, sessionsOf) {
      const { turn, sessionId } = props ?? {}
      const t = key => (TEXT[pickLang()][key] ?? key)
      const [busy, setBusy] = React.useState(false)
      const [gone, setGone] = React.useState(false)
      const [canDelete, setCanDelete] = React.useState(false)

      React.useEffect(() => {
        let alive = true
        if (sessionId === undefined || turn === undefined || turn === null) return () => { alive = false }
        if (turn.status !== 'closed') return () => { alive = false }
        if (gone) { setCanDelete(false); return () => { alive = false } }
        void turnsOf(sessionId).then(turns => {
            if (!alive) return
            const found = turns.find(item => item.turn === turn.turn)
            // 与 TurnTailNodeView 的渲染条件对齐：只有带非空文本的最终助手消息
            // 才渲染 assistant-actions。没有这种消息的轮（失败/中止/重试轮）
            // 从 turnTail 给彻底删除入口；其余轮次操作行里已有图标，不重复。
            setCanDelete(found?.purgeable === true)
          })
          .catch(() => { /* 拿不到就隐藏，不打扰 */ })
        return () => { alive = false }
      }, [sessionId, turn?.turn, turn?.status, gone])

      if (sessionId === undefined || turn === undefined || turn === null) return null
      if (turn.status !== 'closed' || gone || !canDelete) return null
      const number = turn.turn
      if (typeof number !== 'number') return null

      return h('div', {
        style: { display: 'flex', alignItems: 'center', paddingLeft: '6px' },
      }, h('button', {
        type: 'button',
        title: t('purgeTurn'),
        'aria-label': t('purgeTurn'),
        disabled: busy,
        style: { ...ACTION_BUTTON, opacity: busy ? 0.4 : 1, cursor: busy ? 'default' : 'pointer' },
        onMouseEnter: event => {
          if (busy) return
          event.currentTarget.style.background = 'var(--dsw-alias-interactive-bg-hover)'
          event.currentTarget.style.color = 'var(--dsw-alias-state-warn-primary,#b8860b)'
        },
        onMouseLeave: event => {
          event.currentTarget.style.background = 'transparent'
          event.currentTarget.style.color = 'var(--dsw-alias-label-tertiary)'
        },
        onClick: () => {
          if (busy) return
          openConfirm({
            titleText: `${t('purgeTitle')} #${number}`,
            hintText: t('purgeHint'),
            confirmText: t('purgeConfirm'),
            onConfirm: async () => {
              setBusy(true)
              try {
                const result = await callHost({ op: 'deleteTurns', sessionId, turns: [number], purge: true })
                if (result.ok !== true) throw new Error(result.error?.message ?? t('failed'))
                setGone(true)
                if (result.value?.sessionRemoved?.ok === true) {
                  afterSessionRemoved(sessionId)
                  return
                }
                if (result.value?.sessionEmpty === true) {
                  // 会话已经删空，但 Host 没能把它整个摘掉（例如 agent 还在跑）
                  hintAfterSave('（已删空；会话本身还在，稍后可再删一次）')
                  await refreshAfterDelete(sessionsOf(), sessionId)
                  return
                }
                hintAfterSave(`（${t('deleted')} #${number}）`)
                await refreshAfterDelete(sessionsOf(), sessionId)
              } finally {
                setBusy(false)
              }
            },
          })
        },
      }, iconSvg(TRASH_PATH)))
    }

    function makeActions(sessionId, node, refresh, sessionsService) {
      const t = key => (TEXT[pickLang()][key] ?? key)
      const hidden = node.hidden === true
      const editable = node.editable !== false

      const startEdit = async () => {
        let text = node.preview ?? ''
        let seq = node.seq
        try {
          // list 的 preview 只有前 800 字；编辑前取一次完整文本。
          const full = await callHost({ op: 'get', sessionId, messageId: node.messageId })
          if (full?.ok === true && typeof full.value?.text === 'string') {
            text = full.value.text
            if (typeof full.value.seq === 'number') seq = full.value.seq
          }
        } catch (error) {
          console.warn('[ctx-editor] 取完整文本失败，退回 preview', error)
        }
        openEditor({
          sessionId,
          messageId: node.messageId,
          text,
          onDone: result => {
            const disk = result?.disk
            const suffix = disk?.status === 'written'
              ? '（已写入磁盘）'
              : disk?.status === 'failed'
                ? `（磁盘未写入：${disk.reason}）`
                : ''
            // 内存已改。把新内容写进客户端事件窗口，界面立即重绘。
            const refreshed = refreshClientView(sessionsService, sessionId, seq, result?.text ?? '')
            if (!refreshed && !suffix.includes('切换')) {
              hintAfterSave(`${suffix}（界面未自动刷新，请切换会话）`)
            } else {
              hintAfterSave(suffix)
            }
            void refresh()
          },
        })
      }

      const edit = h('button', {
        type: 'button',
        title: editable ? t('edit') : t('readonly'),
        'aria-label': t('edit'),
        style: { ...ACTION_BUTTON, opacity: editable ? 1 : 0.4, cursor: editable ? 'pointer' : 'default' },
        onMouseEnter: event => {
          if (!editable) return
          event.currentTarget.style.background = 'var(--dsw-alias-interactive-bg-hover)'
          event.currentTarget.style.color = 'var(--dsw-alias-label-secondary)'
        },
        onMouseLeave: event => {
          if (!editable) return
          event.currentTarget.style.background = 'transparent'
          event.currentTarget.style.color = 'var(--dsw-alias-label-tertiary)'
        },
        onClick: editable ? () => { void startEdit() } : undefined,
      }, iconSvg(EDIT_PATH))

      const toggle = h('button', {
        type: 'button',
        title: hidden ? t('show') : t('hide'),
        'aria-label': hidden ? t('show') : t('hide'),
        'aria-pressed': hidden ? 'true' : 'false',
        style: {
          ...ACTION_BUTTON,
          color: hidden ? 'var(--dsw-alias-state-warn-primary,#b8860b)' : 'var(--dsw-alias-label-tertiary)',
        },
        onMouseEnter: event => {
          event.currentTarget.style.background = 'var(--dsw-alias-interactive-bg-hover)'
          event.currentTarget.style.color = 'var(--dsw-alias-label-secondary)'
        },
        onMouseLeave: event => {
          event.currentTarget.style.background = 'transparent'
          event.currentTarget.style.color = hidden
            ? 'var(--dsw-alias-state-warn-primary,#b8860b)'
            : 'var(--dsw-alias-label-tertiary)'
        },
        onClick: async () => {
          try {
            const result = await callHost({ op: hidden ? 'show' : 'hide', sessionId, messageId: node.messageId })
            if (result.ok !== true) throw new Error(result.error?.message ?? t('failed'))
            await refresh()
          } catch (error) {
            console.warn('[ctx-editor]', error)
          }
        },
      }, iconSvg(hidden ? EYE_PATH : EYE_OFF_PATH))

      // 删除是「模型思考块」和「用户信息」两种独立操作：
      //   · 助手回复行 → 删这一轮的模型思考 + 工具调用/结果
      //   · 真人用户消息行 → 只删这一条用户提问
      const deleteKind = node.role === 'assistant'
        ? 'model'
        : node.role === 'user' && node.source?.kind === 'user'
          ? 'user'
          : undefined

      const trash = deleteKind === undefined ? null : h('button', {
        type: 'button',
        title: deleteKind === 'model' ? t('deleteModel') : t('deleteUser'),
        'aria-label': deleteKind === 'model' ? t('deleteModel') : t('deleteUser'),
        style: { ...ACTION_BUTTON, color: 'var(--dsw-alias-label-tertiary)' },
        onMouseEnter: event => {
          event.currentTarget.style.background = 'var(--dsw-alias-interactive-bg-hover)'
          event.currentTarget.style.color = 'var(--dsw-alias-state-warn-primary,#b8860b)'
        },
        onMouseLeave: event => {
          event.currentTarget.style.background = 'transparent'
          event.currentTarget.style.color = 'var(--dsw-alias-label-tertiary)'
        },
        onClick: () => {
          openConfirm({
            titleText: deleteKind === 'model' ? t('deleteModelTitle') : t('deleteUserTitle'),
            hintText: deleteKind === 'model' ? t('deleteModelHint') : t('deleteUserHint'),
            confirmText: t('deleteConfirm'),
            onConfirm: async () => {
              const result = deleteKind === 'model'
                ? await callHost({ op: 'deletePromptOnly', sessionId, messageIds: [node.messageId] })
                : await callHost({ op: 'deletePartial', sessionId, kind: 'user', messageIds: [node.messageId] })
              if (result.ok !== true) throw new Error(result.error?.message ?? t('failed'))
              if (result.value?.sessionRemoved?.ok === true) {
                // 删光后整个会话已被移除：别再 resync 一个已经不存在的会话
                afterSessionRemoved(sessionId)
              } else if (result.value?.sessionEmpty === true) {
                // 删空了但 Host 没能整个摘掉（例如 agent 仍在运行）：先正常刷新
                hintAfterSave('（已删空；会话本身还在，稍后可再删一次）')
                await refreshAfterDelete(sessionsService, sessionId)
              } else {
                hintAfterSave(`（${t('deleted')}）`)
                await refreshAfterDelete(sessionsService, sessionId)
              }
            },
          })
        },
      }, iconSvg(TRASH_PATH))

      // 原生 MessageIconActions 的按钮间距是 8px；这里保持一致，看起来才像一排。
      return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '8px' } }, edit, toggle, trash)
    }

    /**
     * 用户消息与模型回复共用一套：两个槽位都由 owner 传入 { messageId }，
     * sessionId 由框架注入在 props 上。
     */
    function MessageActions(props, sessionsOf) {
      const { messageId, sessionId } = props ?? {}
      const [nodes, setNodes] = React.useState(() => cache.get(sessionId)?.nodes ?? null)

      const refresh = React.useCallback(async () => {
        setNodes(await nodesOf(sessionId, true))
      }, [sessionId])

      React.useEffect(() => {
        let alive = true
        if (sessionId === undefined || messageId === undefined) return () => { alive = false }
        void nodesOf(sessionId).then(list => { if (alive) setNodes(list) })
        return () => { alive = false }
      }, [sessionId, messageId])

      if (sessionId === undefined || messageId === undefined) return null
      if (nodes === null) return null
      const node = nodes.find(item => item.messageId === messageId)
      if (node === undefined) return null
      return makeActions(sessionId, node, refresh, sessionsOf())
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        // sessions 是可选依赖：拿得到就用于即时刷新界面，拿不到就退回提示用户切换会话。
        // 放在顶层 inject 里会让整块 UI 等这个服务，缺一个就整组按钮都不出现。
        const sessionsOf = () => {
          try {
            return ctx.get('sessions')
          } catch {
            return undefined
          }
        }
        ctx.slots.inject('conversation.chat.assistant-actions', () => ctx.slots.register({
          name: 'conversation.chat.assistant-actions',
          id: 'ctx-editor',
          order: 20,
        }, props => MessageActions(props, sessionsOf)))

        // DSH 0.3 的用户消息操作行：与 assistant-actions 对称，直接收到 { messageId }。
        ctx.slots.inject('conversation.chat.user-actions', () => ctx.slots.register({
          name: 'conversation.chat.user-actions',
          id: 'ctx-editor',
          order: 20,
        }, props => MessageActions(props, sessionsOf)))

        // 失败/中止的重试轮没有最终助手消息、也没有真人用户消息，
        // 消息操作行不会渲染；这类轮在尾部给一个纯图标删除入口。
        ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
          name: 'conversation.chat.turnTail',
          id: 'ctx-editor-turn-delete',
          order: 30,
        }, props => TurnTailDelete(props, sessionsOf)))
      },
    }
  },
})
})()
