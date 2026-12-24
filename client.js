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
    hint: '保存后对话与模型立即看到新内容；原始日志文件保持原文。之后可点该行操作栏的还原图标（或重开本窗口点「还原原文」）恢复。',
    emptyText: '内容不能为空，未保存',
    saving: '保存中…',
    working: '处理中…',
    revert: '还原原文',
    revertTitle: '还原原文',
    revertHint: '撤销本插件对这条消息的编辑，恢复为原始内容。输入框里未保存的草稿也会放弃，其他消息不受影响。',
    revertConfirm: '确认还原',
    revertConfirmTip: '再次点击确认还原（将放弃输入框中未保存的修改）',
    revertDone: '已还原为原文',
    revertActionTip: '已修改 · 点击还原原文',
    fetchFullFailed: '获取完整内容失败，未打开编辑器（请稍后重试）',
    editSaved: '已保存修改（原始日志文件未改动）',
    editSavedDisk: '已保存修改（已写入日志文件）',
    editNotRefreshed: '已保存修改，但界面未自动刷新，请切换会话查看',
    hideTip: '对模型隐藏（界面仍保留显示）',
    showTip: '取消隐藏（重新发给模型）',
    hideDone: '已对模型隐藏（界面仍保留显示）',
    showDone: '已取消隐藏',
    hideEditedTitle: '隐藏将放弃本条修改',
    hideEditedHint: '这条消息已被你编辑过。隐藏规则会覆盖编辑规则并恢复原文——继续隐藏将放弃这条修改。',
    hideEditedConfirm: '放弃修改并隐藏',
    failed: '操作失败',
    readonly: '工具返回的内容不支持编辑',
    deleteModel: '删除这一轮的思考与骨架（保留提问）',
    deleteUser: '删除这条提问（保留回复）',
    deleteModelShort: '删除这一轮的思考与骨架',
    deleteModelTitle: '删除这一轮的思考与骨架（保留提问）',
    deleteModelHint: '这一轮的思考块、回复、工具调用与结果、轮次骨架（含轮次状态条）会从会话日志里真正删掉，之后不可恢复。你的提问会保留，仍显示在对话里、下一轮模型也仍能看到。注意：后面的轮次号会重排。',
    deleteUserTitle: '删除这条提问（保留回复）',
    deleteUserHint: '注意：这会删掉上方这条你的提问本身，并保留模型回复，操作后不可恢复。如果你想「删掉模型回复、保留提问」，请点下方模型回复那一排操作栏里、与「编辑/隐藏」图标同组的垃圾桶。',
    deleteConfirm: '删除',
    deletedFull: '已删除',
    deleted: '已删除',
    sessionEmptyKept: '已删空；会话本身还在，稍后可再删一次',
    purgeTurn: '彻底删除这一轮',
    purgeTitle: '彻底删除这一轮',
    purgeHint: '这一轮的提问、回复、骨架、提示注入，以及只服务于这一轮的辅助记录，都会从会话日志里删掉，之后不可恢复。后面的轮次号会重排。',
    purgeConfirm: '彻底删除',
    deleteSessionMenu: '删除会话',
    deleteSessionTitle: '删除会话',
    deleteSessionHint: '这会从 DSH 里彻底删除这个会话的全部信息：聊天日志、投影缓存、工作区引用、归档/置顶记录，以及本插件为它保存的编辑规则，之后无法恢复。如果会话正在运行，会先停止它。只想把它从列表里藏起来的话，请用「归档会话」。',
    deleteSessionConfirm: '永久删除',
    deleteSessionDone: '会话已删除',
    deleteSessionGone: '会话已删除，正在刷新…',
  },
  en: {
    edit: 'Edit',
    hide: 'Hide from model',
    show: 'Show again',
    save: 'Save',
    cancel: 'Cancel',
    title: 'Edit this context entry',
    hint: 'The chat and model see the edited text immediately. The original log file stays untouched. Use the restore icon in this row (or reopen this editor) to restore.',
    emptyText: 'Content cannot be empty; nothing saved',
    saving: 'Saving…',
    working: 'Working…',
    revert: 'Restore original',
    revertTitle: 'Restore original text',
    revertHint: 'Discard this plugin edit and restore the original content. Any unsaved draft in this editor will also be discarded; other messages are unaffected.',
    revertConfirm: 'Confirm restore',
    revertConfirmTip: 'Click again to confirm restore (discards unsaved edits in this box)',
    revertDone: 'Original text restored',
    revertActionTip: 'Edited · restore original text',
    fetchFullFailed: 'Failed to load full text; editor not opened. Please try again.',
    editSaved: 'Saved edit (original log file unchanged)',
    editSavedDisk: 'Saved edit (written to log file)',
    editNotRefreshed: 'Edit saved, but view did not auto-refresh. Switch sessions to see it.',
    hideTip: 'Hide from model (still shown in chat)',
    showTip: 'Show to model again',
    hideDone: 'Hidden from model (still shown in chat)',
    showDone: 'Unhidden (sent to model again)',
    hideEditedTitle: 'Hiding discards this edit',
    hideEditedHint: 'This message has edits. The hide rule replaces the edit rule and restores the original text — continuing will discard your edit.',
    hideEditedConfirm: 'Discard edit & hide',
    failed: 'Action failed',
    readonly: 'Tool output is not editable',
    deleteModel: 'Delete this turn\u2019s thinking and skeleton (keep prompt)',
    deleteUser: 'Delete this prompt (keep reply)',
    deleteModelShort: 'Delete this turn\u2019s thinking and skeleton',
    deleteModelTitle: 'Delete this turn\u2019s thinking and skeleton (keep prompt)',
    deleteModelHint: 'This turn\u2019s reasoning, replies, tool calls and results, and turn skeleton (including the turn status row) are physically removed from the session log. This cannot be undone. Your prompt stays visible here and the model still sees it in the next turn. Later turn numbers will shift down.',
    deleteUserTitle: 'Delete this prompt (keep reply)',
    deleteUserHint: 'This removes YOUR prompt bubble above and keeps the model reply. It cannot be undone. If you wanted to remove the model reply while keeping your prompt, use the trash icon grouped with Edit/Hide in the model row bar below.',
    deleteConfirm: 'Delete',
    deletedFull: 'Deleted',
    deleted: 'Deleted',
    sessionEmptyKept: 'Log cleared; session entry still exists and can be deleted later',
    purgeTurn: 'Purge this turn',
    purgeTitle: 'Purge this turn',
    purgeHint: 'This turn\u2019s prompt, replies, skeleton, injected context and auxiliary records that serve only this turn are removed from the session log. This cannot be undone. Later turn numbers shift down.',
    purgeConfirm: 'Purge',
    deleteSessionMenu: 'Delete session',
    deleteSessionTitle: 'Delete session',
    deleteSessionHint: 'This permanently removes everything DSH stores for this session: the chat log, projection cache, workspace references, archive/pin records, and the edit rules this plugin saved for it. It cannot be undone. If the session is running, it is stopped first. To merely hide it from the list, use Archive session instead.',
    deleteSessionConfirm: 'Delete permanently',
    deleteSessionDone: 'Session deleted',
    deleteSessionGone: 'Session deleted, refreshing…',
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

function setAttr(el, key, value) {
  try {
    if (typeof el.setAttribute === 'function') el.setAttribute(key, value)
    else el[key] = value
  } catch { /* ignore */ }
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
const RESTORE_PATH = 'M3 7.5a5 5 0 1 1 .6 4.2M3 3.5v4h4'

window.__ModuleLoader__.load({
  id: '@local/ctx-editor',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    function openEditor({ sessionId, messageId, text, edited, onDone, onRevert }) {
      const t = key => (TEXT[pickLang()][key] ?? key)
      let saving = false

      const overlay = document.createElement('div')
      overlay.style.cssText = 'position:fixed;inset:0;z-index:99999;display:flex;align-items:center;justify-content:center;background:var(--dsw-alias-bg-mask-2,rgba(0,0,0,.35))'

      const panel = document.createElement('div')
      setAttr(panel, 'role', 'dialog')
      setAttr(panel, 'aria-modal', 'true')
      setAttr(panel, 'aria-label', t('title'))
      panel.style.cssText = [
        'width:min(640px,92vw)', 'max-height:80vh', 'overflow:auto', 'display:flex', 'flex-direction:column', 'gap:12px',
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
      save.onmouseenter = () => { if (!saving) save.style.background = '#dfe1e5' }
      save.onmouseleave = () => { save.style.background = '#e8eaed' }

      const applyBusyLook = (btn, next) => {
        btn.disabled = next
        btn.style.opacity = next ? '0.4' : '1'
        btn.style.cursor = next ? 'default' : 'pointer'
      }
      const setSavingUi = next => {
        saving = next
        applyBusyLook(save, next)
        applyBusyLook(cancel, next)
        save.textContent = next ? t('saving') : t('save')
        if (revertBtn) applyBusyLook(revertBtn, next)
      }

      let revertTimer = null
      let disarmRevert = () => {}
      const close = () => {
        if (revertTimer !== null) clearTimeout(revertTimer)
        document.removeEventListener('keydown', onKey)
        overlay.remove()
      }
      const onKey = event => {
        if (event?.isComposing || event?.keyCode === 229) return
        if (event?.key !== 'Escape' || event?.repeat || saving) return
        if (confirmRevert) {
          disarmRevert()
          event.preventDefault?.()
          event.stopPropagation?.()
          return
        }
        event.preventDefault?.()
        event.stopPropagation?.()
        close()
      }

      let revertBtn = null
      let confirmRevert = false
      let revertArmedAt = 0
      disarmRevert = () => {
        confirmRevert = false
        if (revertTimer !== null) { clearTimeout(revertTimer); revertTimer = null }
        if (revertBtn) {
          revertBtn.textContent = t('revert')
          revertBtn.style.color = ''
          setAttr(revertBtn, 'title', t('revert'))
        }
      }
      area.addEventListener('input', () => { if (confirmRevert && !saving) disarmRevert() })
      if (edited === true && typeof onRevert === 'function') {
        revertBtn = mkButton(t('revert'), false)
        revertBtn.style.marginRight = 'auto'
        setAttr(revertBtn, 'title', t('revert'))
        revertBtn.onclick = async () => {
          if (saving) return
          if (!confirmRevert) {
            confirmRevert = true
            revertArmedAt = Date.now()
            revertBtn.textContent = t('revertConfirm')
            revertBtn.style.color = 'var(--dsw-alias-state-warn-primary,#b8860b)'
            setAttr(revertBtn, 'title', t('revertConfirmTip'))
            if (revertTimer !== null) clearTimeout(revertTimer)
            revertTimer = setTimeout(() => { if (!saving) disarmRevert() }, 5000)
            return
          }
          // 防双击穿透：首次点击 400ms 内的第二次点击忽略
          if (Date.now() - revertArmedAt < 400) return
          setSavingUi(true)
          try {
            await onRevert()
            close()
          } catch (error) {
            hint.textContent = `${t('failed')}: ${String(error?.message ?? error)}`
            hint.style.color = 'var(--dsw-alias-state-error-primary,#c00)'
            disarmRevert()
            setSavingUi(false)
          }
        }
      }

      cancel.onclick = () => { if (!saving) close() }
      save.onclick = async () => {
        if (saving) return
        if (area.value.trim() === '') {
          hint.textContent = t('emptyText')
          hint.style.color = 'var(--dsw-alias-state-error-primary,#c00)'
          return
        }
        setSavingUi(true)
        try {
          const result = await callHost({ op: 'edit', sessionId, messageId, text: area.value })
          if (result.ok !== true) throw new Error(result.error?.message ?? t('failed'))
          close()
          await onDone?.(result.value ?? null)
        } catch (error) {
          hint.textContent = `${t('failed')}: ${String(error?.message ?? error)}`
          hint.style.color = 'var(--dsw-alias-state-error-primary,#c00)'
          setSavingUi(false)
        }
      }
      overlay.addEventListener('click', event => { if (event.target === overlay && !saving) close() })
      document.addEventListener('keydown', onKey)

      if (revertBtn) row.append(revertBtn)
      row.append(cancel, save)
      panel.append(title, hint, area, row)
      overlay.append(panel)
      document.body.append(overlay)
      area.focus()
      area.setSelectionRange(area.value.length, area.value.length)
    }

    let sessionsServiceGlobal = null
    const cache = new Map()
    const turnsCache = new Map()
    const inflightNodes = new Map()
    const inflightTurns = new Map()
    const tailOpening = new Set()
    const inflightFullText = new Map()

    async function nodesOf(sessionId, force = false) {
      const hit = cache.get(sessionId)
      if (!force && hit !== undefined && Date.now() - hit.at < 1000) return hit.nodes
      if (inflightNodes.has(sessionId)) return inflightNodes.get(sessionId)
      const p = (async () => {
        try {
          const result = await callHost({ op: 'list', sessionId })
          const nodes = result.ok === true ? result.value.nodes : []
          cache.set(sessionId, { at: Date.now(), nodes })
          return nodes
        } catch {
          return hit?.nodes ?? []
        }
      })().finally(() => { inflightNodes.delete(sessionId) })
      inflightNodes.set(sessionId, p)
      return p
    }

    /** 轮次清单短缓存 + in-flight 去重：turnTail 每个关闭轮都会问一次，避免 N 次并发扫描。 */
    async function turnsOf(sessionId, force = false) {
      const hit = turnsCache.get(sessionId)
      if (!force && hit !== undefined && Date.now() - hit.at < 2000) return hit.turns
      if (inflightTurns.has(sessionId)) return inflightTurns.get(sessionId)
      const p = (async () => {
        try {
          const result = await callHost({ op: 'listTurns', sessionId })
          const turns = result?.ok === true ? (result.value?.turns ?? []) : []
          turnsCache.set(sessionId, { at: Date.now(), turns })
          return turns
        } catch {
          return hit?.turns ?? []
        }
      })().finally(() => { inflightTurns.delete(sessionId) })
      inflightTurns.set(sessionId, p)
      return p
    }

    function iconSvg(path) {
      return h('svg', { ...SVG_BASE, style: ACTION_ICON }, h('path', { d: path }))
    }

    /** 通用浮层：一块面板 + 确认框，删除轮次用。 */
    function openConfirm({ titleText, hintText, confirmText, onConfirm, repairSessionId }) {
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

      let running = false
      const onKey = event => {
        if (event?.isComposing || event?.keyCode === 229) return
        if (event?.key === 'Escape' && !running && !event?.repeat) {
          event.preventDefault?.()
          event.stopPropagation?.()
          close()
        }
      }
      const close = () => {
        document.removeEventListener('keydown', onKey)
        overlay.remove()
      }

      const cancel = mk(t('cancel'), false)
      cancel.onclick = () => { if (!running) close() }

      const repairBtn = mk(pickLang() === 'zh' ? '尝试无损修复系统头结构' : 'Try non-destructive head-order repair', false)
      repairBtn.style.display = 'none'
      repairBtn.style.marginRight = 'auto'
      repairBtn.onclick = async () => {
        if (running || typeof repairSessionId !== 'string' || repairSessionId === '') return
        running = true
        repairBtn.disabled = true
        repairBtn.style.opacity = '0.4'
        repairBtn.textContent = TEXT[pickLang()].working
        try {
          const result = await callHost({ op: 'repairHead', sessionId: repairSessionId })
          if (result.ok !== true) throw new Error(result.error?.message ?? t('failed'))
          close()
          hintAfterSave(pickLang() === 'zh' ? '已修复系统提示头顺序（未删除任何消息），请重新执行刚才的操作' : 'System head order repaired (no messages deleted). Please retry the action.')
          const sessions = sessionsServiceGlobal
          if (sessions) {
            try { await refreshAfterDelete(sessions, repairSessionId) } catch { /* ignore */ }
          }
        } catch (error) {
          hint.textContent = `${hintText}\n\n${t('failed')}: ${String(error?.message ?? error)}`
          hint.style.color = 'var(--dsw-alias-state-error-primary,#c00)'
          running = false
          repairBtn.disabled = false
          repairBtn.style.opacity = '1'
          repairBtn.textContent = pickLang() === 'zh' ? '尝试无损修复系统头结构' : 'Try non-destructive head-order repair'
        }
      }
      const confirm = mk(confirmText, true)
      confirm.onmouseenter = () => { if (!running) confirm.style.background = '#dfe1e5' }
      confirm.onmouseleave = () => { confirm.style.background = '#e8eaed' }
      confirm.onclick = async () => {
        if (running) return
        running = true
        confirm.disabled = true
        cancel.disabled = true
        confirm.style.opacity = '0.4'
        confirm.style.cursor = 'default'
        confirm.textContent = t('working')
        try {
          await onConfirm()
          close()
        } catch (error) {
          hint.textContent = `${hintText}\n\n${t('failed')}: ${String(error?.message ?? error)}`
          hint.style.color = 'var(--dsw-alias-state-error-primary,#c00)'
          if (String(error?.message ?? error).includes('没有受保护的系统头') && typeof repairSessionId === 'string' && repairSessionId !== '') {
            repairBtn.style.display = ''
            hint.textContent = `${hint.textContent}\n\n${pickLang() === 'zh' ? '提示：这是此前「保留提问」删除系统头后轮次后又继续发消息造成的结构错位；可点左下角按钮无损调整顺序（不删任何消息）。' : 'Hint: a previous keep-prompt deletion removed the system head; you can repair the order without deleting messages.'}`
          }
          running = false
          confirm.disabled = false
          cancel.disabled = false
          confirm.style.opacity = '1'
          confirm.style.cursor = 'pointer'
          confirm.textContent = confirmText
        }
      }

      overlay.addEventListener('click', event => { if (event.target === overlay && !running) close() })
      document.addEventListener('keydown', onKey)
      row.append(repairBtn, cancel, confirm)
      panel.append(title, hint, row)
      setAttr(panel, 'role', 'dialog')
      setAttr(panel, 'aria-modal', 'true')
      setAttr(panel, 'aria-label', titleText)
      setAttr(hint, 'aria-live', 'polite')
      overlay.append(panel)
      document.body.append(overlay)
      cancel.focus()
    }

    /** 在页面右下角弹一条短暂提示，告诉用户改动生效范围。 */
    function hintAfterSave(text) {
      const tip = document.createElement('div')
      setAttr(tip, 'role', 'status')
      tip.textContent = String(text)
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
    function clearWarmProjections(session) {
      try {
        let openState
        try { openState = session?.getSnapshot?.()?.openState } catch { openState = undefined }
        const willReload = typeof session?.resync === 'function' && openState !== 'cold'
        const projections = session?.projections
        if (willReload && typeof projections?.clear === 'function') projections.clear()
      } catch (error) {
        console.warn('[ctx-editor] clearing projections failed', error)
      }
    }

    async function refreshClientView(sessionsService, sessionId, seq, text) {
      try {
        const binding = sessionsService?.binding?.(sessionId)
        const session = binding?.session
        if (typeof session?.resync === 'function') {
          clearWarmProjections(session)
          try {
            await session.resync()
            return true
          } catch (error) {
            console.warn('[ctx-editor] resync failed', error)
            if (binding?.eventSource !== undefined) return patchClientEvent(sessionsService, sessionId, seq, text)
            return false
          }
        }
        if (binding?.eventSource !== undefined) {
          return patchClientEvent(sessionsService, sessionId, seq, text)
        }
        return false
      } catch (error) {
        console.warn('[ctx-editor] refreshClientView failed', error)
        return false
      }
    }

    async function refreshAfterDelete(sessionsService, sessionId) {
      cache.clear()
      turnsCache.clear()
      let session
      try { session = sessionsService?.binding?.(sessionId)?.session } catch { session = undefined }
      // 删轮次后日志变短：Host 重新折出的投影 asOfSeq 一定小于客户端旧投影行的 seq，
      // higher-seq-wins 会把新 baseline 丢掉；必须先在 resync 前清投影 store。
      clearWarmProjections(session)
      try {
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
    function afterSessionRemoved(sessionId, tip) {
      for (const key of [
        `dsh.conversation.${sessionId}`,
        `dsh.sidebar-right.v1.${sessionId}`,
        `dsh.composer-draft-attachments-unloaded.${sessionId}`,
      ]) {
        try { localStorage.removeItem(key) } catch { /* 忽略 */ }
      }
      hintAfterSave(tip ?? '（会话已删空，正在返回会话列表…）')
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

      const anchorSeq = typeof props?.seq === 'number' ? props.seq : undefined

      React.useEffect(() => {
        let alive = true
        if (sessionId === undefined || turn === undefined || turn === null) return () => { alive = false }
        if (turn.status !== 'closed') return () => { alive = false }
        if (gone) { setCanDelete(false); return () => { alive = false } }
        void turnsOf(sessionId).then(turns => {
            if (!alive) return
            const found = anchorSeq !== undefined
              ? (turns.find(item => anchorSeq >= item.startSeq && anchorSeq <= item.endSeq) ?? turns.find(item => item.turn === turn.turn))
              : turns.find(item => item.turn === turn.turn)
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
        onClick: async () => {
          if (busy || tailOpening.has(sessionId)) return
          tailOpening.add(sessionId)
          try {
          // 打开确认框前强制拉一次最新轮次列表，并绑定稳定的锚点 seq 防止删错轮
          const latest = await turnsOf(sessionId, true)
          const found = anchorSeq !== undefined
            ? (latest.find(item => anchorSeq >= item.startSeq && anchorSeq <= item.endSeq) ?? latest.find(item => item.turn === number))
            : latest.find(item => item.turn === number)
          if (found === undefined || found.purgeable !== true) {
            hintAfterSave(pickLang() === 'zh' ? '轮次状态已变化，请刷新后重试' : 'Turn state changed; refresh and retry')
            return
          }
          openConfirm({
            titleText: `${t('purgeTitle')} #${number}`,
            hintText: t('purgeHint'),
            confirmText: t('purgeConfirm'),
            repairSessionId: sessionId,
            onConfirm: async () => {
              setBusy(true)
              try {
                const result = await callHost({
                  op: 'deleteTurns',
                  sessionId,
                  turns: [found.turn],
                  ...(anchorSeq !== undefined ? { targetSeqs: [anchorSeq] } : {}),
                  purge: true,
                })
                if (result.ok !== true) throw new Error(result.error?.message ?? t('failed'))
                setGone(true)
                if (result.value?.sessionRemoved?.ok === true) {
                  afterSessionRemoved(sessionId)
                  return
                }
                if (result.value?.sessionEmpty === true) {
                  // 会话已经删空，但 Host 没能把它整个摘掉（例如 agent 还在跑）
                  hintAfterSave(t('sessionEmptyKept'))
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
          } catch (error) {
            hintAfterSave(`${t('failed')}: ${String(error?.message ?? error)}`)
          } finally {
            tailOpening.delete(sessionId)
          }
        },
      }, iconSvg(TRASH_PATH)))
    }

    function makeActions(sessionId, node, refresh, sessionsService, busyState) {
      const t = key => (TEXT[pickLang()][key] ?? key)
      const hidden = node.hidden === true
      const editable = node.editable !== false
      const rowBusy = busyState?.[0] === true
      const setRowBusy = fn => { try { busyState?.[1]?.(fn) } catch { /* 组件已卸载 */ } }

      const startEdit = async () => {
        if (rowBusy) return
        const key = `${sessionId}:${node.messageId}`
        if (inflightFullText.has(key)) return
        // 只接受 get 返回的全文；绝不用 800 字 preview 冒充全文（否则保存会截断长文）。
        const p = (async () => {
          const full = await callHost({ op: 'get', sessionId, messageId: node.messageId })
          if (full?.ok !== true || typeof full.value?.text !== 'string') {
            hintAfterSave(t('fetchFullFailed'))
            return
          }
          const text = full.value.text
          const seq = typeof full.value.seq === 'number' ? full.value.seq : node.seq
          openEditor({
            sessionId,
            messageId: node.messageId,
            text,
            edited: node.edited === true,
            onDone: async result => {
              const refreshed = await refreshClientView(sessionsService, sessionId, seq, result?.text ?? '')
              if (!refreshed) hintAfterSave(t('editNotRefreshed'))
              else hintAfterSave(result?.disk?.status === 'written' ? t('editSavedDisk') : t('editSaved'))
              await refresh()
            },
            onRevert: () => revertOriginal(),
          })
        })().catch(error => {
          console.warn('[ctx-editor] 取完整文本失败', error)
          hintAfterSave(t('fetchFullFailed'))
        }).finally(() => { inflightFullText.delete(key) })
        inflightFullText.set(key, p)
      }

      const revertOriginal = async () => {
        const result = await callHost({ op: 'resetMessage', sessionId, messageId: node.messageId })
        if (result.ok !== true) throw new Error(result.error?.message ?? t('failed'))
        await refreshAfterDelete(sessionsService, sessionId)
        hintAfterSave(t('revertDone'))
        await refresh()
      }

      const edit = h('button', {
        type: 'button',
        title: editable ? t('edit') : t('readonly'),
        'aria-label': t('edit'),
        'aria-disabled': (!editable || rowBusy) ? 'true' : 'false',
        disabled: rowBusy || !editable,
        style: { ...ACTION_BUTTON, opacity: (editable && !rowBusy) ? 1 : 0.4, cursor: (editable && !rowBusy) ? 'pointer' : 'default' },
        onMouseEnter: event => {
          if (!editable || rowBusy) return
          event.currentTarget.style.background = 'var(--dsw-alias-interactive-bg-hover)'
          event.currentTarget.style.color = 'var(--dsw-alias-label-secondary)'
        },
        onMouseLeave: event => {
          event.currentTarget.style.background = 'transparent'
          event.currentTarget.style.color = 'var(--dsw-alias-label-tertiary)'
        },
        onClick: (editable && !rowBusy) ? () => { void startEdit() } : undefined,
      }, iconSvg(EDIT_PATH))

      const doToggleHidden = async () => {
        setRowBusy(true)
        try {
          const result = await callHost({ op: hidden ? 'show' : 'hide', sessionId, messageId: node.messageId })
          if (result.ok !== true) throw new Error(result.error?.message ?? t('failed'))
          // 隐藏规则可能改变内存内容覆盖，整窗 resync 让界面与模型保持一致
          await refreshAfterDelete(sessionsService, sessionId)
          hintAfterSave(t(hidden ? 'showDone' : 'hideDone'))
          await refresh()
        } catch (error) {
          console.warn('[ctx-editor]', error)
          hintAfterSave(`${t('failed')}: ${String(error?.message ?? error)}`)
        } finally {
          setRowBusy(false)
        }
      }

      const toggle = h('button', {
        type: 'button',
        title: hidden ? t('showTip') : t('hideTip'),
        'aria-label': hidden ? t('showTip') : t('hideTip'),
        disabled: rowBusy,
        style: {
          ...ACTION_BUTTON,
          opacity: rowBusy ? 0.4 : 1,
          color: hidden ? 'var(--dsw-alias-state-warn-primary,#b8860b)' : 'var(--dsw-alias-label-tertiary)',
        },
        onMouseEnter: event => {
          if (rowBusy) return
          event.currentTarget.style.background = 'var(--dsw-alias-interactive-bg-hover)'
          event.currentTarget.style.color = 'var(--dsw-alias-label-secondary)'
        },
        onMouseLeave: event => {
          event.currentTarget.style.background = 'transparent'
          event.currentTarget.style.color = hidden ? 'var(--dsw-alias-state-warn-primary,#b8860b)' : 'var(--dsw-alias-label-tertiary)'
        },
        onClick: () => {
          if (rowBusy) return
          if (!hidden && node.edited === true) {
            openConfirm({
              titleText: t('hideEditedTitle'),
              hintText: t('hideEditedHint'),
              confirmText: t('hideEditedConfirm'),
              onConfirm: doToggleHidden,
            })
          } else {
            void doToggleHidden()
          }
        },
      }, iconSvg(hidden ? EYE_PATH : EYE_OFF_PATH))

      const revert = node.edited === true
        ? h('button', {
          type: 'button',
          title: t('revertActionTip'),
          'aria-label': t('revert'),
          disabled: rowBusy,
          style: { ...ACTION_BUTTON, marginLeft: '4px', opacity: rowBusy ? 0.4 : 1, color: 'var(--dsw-alias-state-warn-primary,#b8860b)' },
          onMouseEnter: event => {
            if (rowBusy) return
            event.currentTarget.style.background = 'var(--dsw-alias-interactive-bg-hover)'
          },
          onMouseLeave: event => {
            event.currentTarget.style.background = 'transparent'
          },
          onClick: () => {
            if (rowBusy) return
            openConfirm({
              titleText: t('revertTitle'),
              hintText: t('revertHint'),
              confirmText: t('revertConfirm'),
              onConfirm: async () => {
                setRowBusy(true)
                try {
                  await revertOriginal()
                } finally {
                  setRowBusy(false)
                }
              },
            })
          },
        }, iconSvg(RESTORE_PATH))
        : null

      // 删除是「模型思考块」和「用户信息」两种独立操作：
      //   · 助手回复行 → 保留提问，删这一轮的思考/回复/骨架
      //   · 真人用户消息行 → 只删这一条用户提问，保留回复
      const deleteKind = node.role === 'assistant'
        ? 'model'
        : node.role === 'user' && node.source?.kind === 'user'
          ? 'user'
          : undefined

      const trash = deleteKind === undefined ? null : h('button', {
        type: 'button',
        title: deleteKind === 'model' ? t('deleteModel') : t('deleteUser'),
        'aria-label': deleteKind === 'model' ? t('deleteModel') : t('deleteUser'),
        disabled: rowBusy,
        style: { ...ACTION_BUTTON, opacity: rowBusy ? 0.4 : 1, color: deleteKind === 'user' ? 'var(--dsw-alias-state-warn-primary,#b8860b)' : 'var(--dsw-alias-label-tertiary)' },
        onMouseEnter: event => {
          if (rowBusy) return
          event.currentTarget.style.background = 'var(--dsw-alias-interactive-bg-hover)'
          event.currentTarget.style.color = 'var(--dsw-alias-state-warn-primary,#b8860b)'
        },
        onMouseLeave: event => {
          event.currentTarget.style.background = 'transparent'
          event.currentTarget.style.color = deleteKind === 'user' ? 'var(--dsw-alias-state-warn-primary,#b8860b)' : 'var(--dsw-alias-label-tertiary)'
        },
        onClick: () => {
          if (rowBusy) return
          openConfirm({
            titleText: deleteKind === 'model' ? t('deleteModelTitle') : t('deleteUserTitle'),
            hintText: deleteKind === 'model' ? t('deleteModelHint') : t('deleteUserHint'),
            confirmText: t('deleteConfirm'),
            repairSessionId: sessionId,
            onConfirm: async () => {
              setRowBusy(true)
              try {
                const result = deleteKind === 'model'
                  ? await callHost({ op: 'deletePromptOnly', sessionId, messageIds: [node.messageId] })
                  : await callHost({ op: 'deletePartial', sessionId, kind: 'user', messageIds: [node.messageId] })
                if (result.ok !== true) throw new Error(result.error?.message ?? t('failed'))
                if (result.value?.sessionRemoved?.ok === true) {
                  afterSessionRemoved(sessionId)
                } else if (result.value?.sessionEmpty === true) {
                  hintAfterSave(t('sessionEmptyKept'))
                  await refreshAfterDelete(sessionsService, sessionId)
                } else {
                  hintAfterSave(t('deletedFull'))
                  await refreshAfterDelete(sessionsService, sessionId)
                }
              } finally {
                setRowBusy(false)
              }
            },
          })
        },
      }, iconSvg(TRASH_PATH))

      return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '8px' } }, edit, toggle, trash, revert)
    }

    /**
     * 用户消息与模型回复共用一套：两个槽位都由 owner 传入 { messageId }，
     * sessionId 由框架注入在 props 上。
     */
    function MessageActions(props, sessionsOf) {
      const { messageId, sessionId } = props ?? {}
      const [nodes, setNodes] = React.useState(() => cache.get(sessionId)?.nodes ?? null)
      const [rowBusy, setRowBusy] = React.useState(false)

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
      return makeActions(sessionId, node, refresh, sessionsOf(), [rowBusy, setRowBusy])
    }

    /** 会话右键菜单里的删除图标（与消息操作行同一枚垃圾桶）。 */
    function DeleteSessionMenuIcon() {
      return iconSvg(TRASH_PATH)
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        try { sessionsServiceGlobal = ctx.get('sessions') } catch { sessionsServiceGlobal = null }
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

        // 会话右键菜单：「删除会话」放在内置「归档会话」之后。
        // 归档只是隐藏；删除会把日志、缓存、工作区引用等全部清掉。
        ctx.slots.inject('contextMenu.icon', function* () {
          yield ctx.slots.register({ name: 'contextMenu.icon', key: 'ctx-editor.delete-session' }, DeleteSessionMenuIcon)
        })
        if (typeof ctx.inject === 'function') {
          ctx.inject(['contextMenus'], (scope) => {
            scope.effect(() => scope.contextMenus.register({
              id: 'ctx-editor.delete-session',
              target: 'session',
              order: 700,
              resolve: ({ sessionId, displayTitle }) => {
                const t = key => (TEXT[pickLang()][key] ?? key)
                const zh = pickLang() === 'zh'
                return [{
                  id: 'repair-head-session',
                  label: zh ? '修复日志保护头（历史加载失败时）' : 'Repair system head (history fails to load)',
                  separatorBefore: true,
                  run: () => {
                    openConfirm({
                      titleText: zh ? '修复会话系统头结构' : 'Repair system head order',
                      hintText: zh
                        ? '用于历史加载失败、报 system/message requires a protected first surface head / 前面没有受保护的系统头的会话。会把悬在系统头前面的孤儿消息无损挪到系统头后面（不删除任何消息、不改正文），修复前会自动备份原日志。确认继续？'
                        : 'For sessions failing history load with protected-head errors. Moves orphan surface messages after the protected system head without deleting or editing any message, and backs up the log first.',
                      confirmText: zh ? '开始修复' : 'Repair',
                      onConfirm: async () => {
                        const r = await callHost({ op: 'repairHead', sessionId })
                        if (r.ok !== true) throw new Error(r.error?.message ?? t('failed'))
                        hintAfterSave(zh ? '修复完成（原日志已备份），请点击会话重新加载历史' : 'Repaired (log backed up). Click the session to reload history.')
                        try { await sessionsOf()?.refresh?.() } catch { /* ignore */ }
                      },
                    })
                  },
                }, {
                  id: 'delete-session',
                  label: t('deleteSessionMenu'),
                  icon: { key: 'ctx-editor.delete-session' },
                  danger: true,
                  separatorBefore: true,
                  run: () => {
                    const title = displayTitle ? `${t('deleteSessionTitle')}「${displayTitle}」` : t('deleteSessionTitle')
                    openConfirm({
                      titleText: title,
                      hintText: t('deleteSessionHint'),
                      confirmText: t('deleteSessionConfirm'),
                      onConfirm: async () => {
                        let result
                        try {
                          result = await callHost({ op: 'deleteSession', sessionId })
                        } catch (error) {
                          throw new Error(String(error?.message ?? error))
                        }
                        if (result.ok !== true) throw new Error(result.error?.message ?? t('failed'))
                        cache.delete(sessionId)
                        turnsCache.delete(sessionId)
                        // 当前主对话被删：清本地草稿并刷新页面回到会话列表。
                        const sessions = sessionsOf()
                        let isCurrent = false
                        try {
                          const info = sessions?.retainInfo?.(sessionId)?.getSnapshot?.()
                          isCurrent = (info?.retainedBy?.mainView ?? 0) > 0
                        } catch { isCurrent = false }
                        if (isCurrent) {
                          afterSessionRemoved(sessionId, t('deleteSessionGone'))
                          return
                        }
                        hintAfterSave(t('deleteSessionDone'))
                        try { await sessions?.refresh?.() } catch { /* 列表经 api-session/removed 也会更新 */ }
                      },
                    })
                  },
                }]
              },
            }), 'ctx-editor: session delete menu')
          })
        }
      },
    }
  },
})
})()
