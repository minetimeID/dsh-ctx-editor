# 上下文编辑器（ctx-editor）

在消息进入模型之前编辑、隐藏上下文条目，或者把模型思考块 / 用户信息 / 整轮从会话日志里删掉。
删光之后会话会整个消失，不会留下一个空壳。

## 能力

| 操作 | 用户消息 | 助手消息 | 工具返回 |
|---|---|---|---|
| 编辑文本 | ✅ | ✅ | ❌ 只读 |
| 隐藏（不发给模型） | ✅ | ✅ | ✅ |
| 删除思考块与轮次骨架（保留提问） | — | ✅ 助手行垃圾桶 | ✅ |
| 删除用户信息 | ✅（只删这条真人提问） | — | — |
| 删除整轮（失败/中止轮兜底） | ✅ | — | — |
| 系统提示词 | ❌ 受保护 | ❌ | ❌ |

## 用法

消息气泡的操作行（复制按钮旁）两个图标：

- **编辑**（铅笔）—— 弹窗修改该条文字，保存后模型看到新内容
- **隐藏**（划掉的眼睛）—— 该条不再进入模型请求；再点一次恢复
- **删除**（垃圾桶小图标）—— 与原生图标同尺寸，放在操作行内：
  - 助手回复行：删除**这一轮的思考块、回复、工具调用/结果、job、重试、translator 派生事件、
    注入消息与轮次骨架**，只留下该轮的真人提问。留下的提问落在轮次之外（orphan
    `user/message`），仍然显示在对话里、下一轮模型也仍然看得到。
  - 真人用户消息行：只删除**这一条用户信息**，模型回复保留
  - 两种删除互不依赖，可以分别做，也可以在同一轮里先后做
  - 会话必须空闲（没有正在进行的轮次），否则拒绝
  - **删光后自动删除整个会话**：如果删完日志里已经没有任何对话内容（没有任何
    `user/message` / `assistant/message` / `system/message` / `tool/result` /
    `developer/message`），Host 会把整个会话从运行时与磁盘上一并摘掉（详见下文）

**失败 / 中止 / 没有最终回复的轮**没有带正文的最终助手消息，消息操作行不会渲染，
所以在轮次尾部（`conversation.chat.turnTail`）给一个同样样式的纯图标按钮，
做的是**彻底删除这一轮**（`deleteTurns` + `purge`）：整轮连同只服务于它的辅助记录一起删。
判断依据是 `listTurns` 返回的 `purgeable`（没有带非空文本的最终助手消息）；正常轮次不重复显示。

彻底删除（`purge`）相对普通整轮删除多做的清理：

- 插件的 `plugin:ctx-editor/op`：目标消息已随删轮消失的记录整条删掉（含曾经编辑过的文本）
- 轮外的 `plugin:translator/*`：位置归属前面那一轮、且那一轮被删的，一起删掉
- 轮外的 `model/selection`：紧贴在被删轮之前 5 分钟内的那条模型选择记录，一起删掉
- 保护头：普通模式仍拒绝删掉保护头所在轮；purge / keepPrompt 模式改为**按删除后幸存的
  事件重放一遍 surface** 来判定（`headProblemAfterDeletion`），只在真的会让某条
  `system/message` 失去依托时才拒绝，并指出该把哪一轮一起删：
  - 替换型系统头（如 `seq 235 system/message surfaceOp: replace 7-7`）被删掉后，
    最初的系统头 `seq 7` 会重新成为 surface 头 —— **这是合法的，不再被误拦**
  - 删掉最初的系统头（`seq 7`）而第 9 轮的替换投影还引用它 → 拒绝，提示
    「删掉第 1 轮（第 7 条）的系统提示头之后，第 9 轮（第 235 条）system/message 的
    替换投影还指向它，日志会不合法。请把第 9 轮一起删掉」
- 落盘后清掉 `storages/session_projcache/sessions/<sessionId>.json`（里面是删前的
  `turnOutline` / 标题 / 统计摘要），下次按新日志重新生成

普通整轮删除（`deleteTurns`，不带 `purge`）仍保留在 Host API 里：删整轮会移除该轮的提问、
回复、工具与轮次骨架，seq 重排、turn 号重排为 1..M；含最初的系统提示头的轮次不允许删。

**注意**：purge 只清理会话日志和 DSH 派生缓存；不会做磁盘物理擦除。zstd 日志按原子重写
替换整个文件，旧文件被删除，但磁盘空闲块不保证擦除。

## 实现方式

### 编辑 / 隐藏：不写会话日志

编辑/隐藏规则存在独立文件：

```
$DSH_HOME/ctx-editor/rules/<sessionId>.json
```

模型侧生效靠给 `Session.deriveMessages()` / `deriveEventMessage()` 打视图补丁：

- 编辑 → 用新内容替换投影出的消息
- 隐藏 → 从投影结果里过滤掉

### 删除轮次：重写日志（`delete.js`）

这是唯一会改变事件总数的操作。核心是一个纯函数
`planTurnDeletion(events, turns)`，只做「旧日志 → 新日志」的变换，
不碰任何 DSH 内部对象，因此可以离线单测。

局部删除是另一个纯函数 `planPartialDeletion(events, { kind, turns?, messageIds? })`：

- `kind: 'model'`：删该轮 `assistant/message`、`tool/call`、`tool/result`、`job/registered`、`job/settled`、`assistant/attempt`、`llm/retry*`、`tool/ptc-dispatch*`、`plugin:translator/*`；再清掉因此变空的 `step/start`+`step/end` 对并重排 step 号
- `kind: 'user'`：只删该轮 `user/message` 且 `source.kind === 'user'` 的真人消息（不动 `runtime-context`/`skill-catalog`/`time-context`/`model-selection` 等系统注入），连同它对应的 `agent/inbox/spliced` 插入与移除事件一起删
- 两种 `kind` 都支持用 `messageIds` 精确定位（前端走的是这条路）
- 轮次骨架（`turn/start`、`turn/end`、`step/*`、`request/header` 等）不动，turn 号不变

「只留提问」是第三个纯函数 `planKeepPromptDeletion(events, turns)`，等价于
`planTurnDeletion(events, turns, { keepPrompt: true })`：

- 该轮**真人** `user/message`（`source.kind === 'user'`）从删除集里摘出来，成为轮外的 orphan 事件
- 其余全部删掉：`turn/start`、`turn/end`、`step/*`、`assistant/message`、`tool/*`、`job/*`、
  `request/header`、`request/context`、`system/message`、`developer/message`、
  `runtime-context` / `time-context` / `skill-catalog` / `model-selection` 等注入、
  以及只服务于该轮的 translator 对、`plugin:ctx-editor/op`、`session/title` 等
- 保留的提问对应的 `agent/inbox/spliced` 插入与移除记录一并删掉（否则下一轮会把它再消费一次）
- 幸存轮次的 turn 号重排为 `1..M`；被删轮里没有 turn 号可重排（骨架已消失）
- 删掉某一轮之后，`turnMap` 会把后面的轮次号整体前移，与普通整轮删除一致

一次删除要做的事：

| 步骤 | 说明 |
|---|---|
| ① 轮区间 | `turn/start` 到对应 `turn/end` 之间的事件全删（含工具调用与 job） |
| ② inbox 配对 | 轮前那条把用户消息塞进队列的 `agent/inbox/spliced` 以及消费它的移除记录一起删，否则重放时消息会「复活」 |
| ③ 标题级联 | `session/title` / `session/title-llm-request` 的 `messageSeqs` 指向被删消息时，整条标题一起删 |
| ④ translator 级联 | `plugin:translator/result` 的 `requestSeq` 指向被删请求时，结果一起删 |
| ⑤ 引用重映射 | `sourceEventSeqs`、`surfaceOp.startSeq/endSeq`、`messageSeqs`、`requestSeq`、`throughSeq`、`headerSeq`、`shadowedSeqs`、`shadowedRange`、`targets[].seq`、`sourceEventSeq` 全部改写到新序号 |
| ⑥ 重编号 | 幸存事件 `seq = 0..N-1`，`turn/start` 顺序重编成 `1..M` |
| ⑦ 自检 | seq 稠密、turn/step 闭合、工具配对、保护头、标题引用、确认标记 |

### 删光之后：整个会话一起消失

keepPrompt 删除留下的是 orphan `user/message`，所以「把每轮都删成只留提问」不会触发
自动删除；只有连这些提问也删掉（或整轮删光）之后，日志里已经没有任何消息类事件，
`commitDeletion` 会把结果交给 `removeSessionData`：

| 步骤 | 说明 |
|---|---|
| ① 空闲检查 | agent 还在跑就整体放弃自动删除（保留刚删好的日志），返回 `sessionRemoved.ok = false` |
| ② 关写句柄 | `session.data.close()`，写锁随之释放 |
| ③ 摘 SessionStore | 用 entry 自己的 `detach()`，它会发 `session/disposed`；持久化关句柄、投影缓存回写、标题任务中止、前端 `api-session/removed` 都走正常关闭流程 |
| ④ 摘 AgentRegistry | `agents.detachEntered(entry)` 发 `agent/disposed`（在 ③ 之后做，避免再发一条 `api-session/added`） |
| ⑤ 投影缓存 | 停脏定时器后删内存表 + 磁盘记录（`storages/session_projcache/sessions/<id>.json`） |
| ⑥ 日志目录 | 目录名以 `session-` 开头时递归删（日志 + 锁文件）；否则只删日志文件本身，绝不误删别人的父目录 |
| ⑦ 工作区 | 遍历 `workspaceRegistry.list()` 对每个含该会话的 workspace 调 `detachSession(id)`，再 `unarchiveSession` / `unpinSession` |
| ⑧ 插件状态 | 删本插件规则文件 `rules/<id>.json` 与内存规则表 |

前端收到 `sessionRemoved.ok === true` 后，会清掉该会话的三个 `localStorage` 键
（草稿、右侧面板、未上传附件），然后刷新页面回到会话列表 —— 因为当前会话已经不存在，
留在旧视图里只会假死。

物理层按原有 zstd 帧布局重写：首帧仍是单独一行 header，其余帧沿用原容量，
空帧丢弃，写临时文件→逐条复验→`rename` 原子替换。失败则原文件不动。

### 运行时同步

磁盘改完之后，内存与各处缓存必须一起跟上，否则下一次追加或刷新就会错位：

- `session.log` 与 `session.data.events` **两个数组原地重灌**（保持引用不变，`SurfaceManager.log` 指着它）
- 清派生缓存与 data 快照缓存，把表面折叠的 `_state` / `_lastProcessedSeq` 归零重放
- 清 `sessionData.states` / `sessionProjections.viewCells` / `tokenMeter.states` 里按视图缓存的状态
- 作废投影检查点缓存（内存脏队列 + 存储表）与持久化的冷读缓存
- 关闭旧写句柄并按新长度重开，更新 `data.handle` / `data.storedCount`（句柄记着旧的 `cursor`，不换会被判定为「日志缩水」）
- 修正 live agent 的 `phase.lastTurn`、`requestSurfaceGeneration`、`runtimeContext.retained`

### 补丁挂载：三路覆盖

`deriveMessages` 是**原型方法**，补丁挂在**实例**上。而 DSH 的 Session 是**懒加载**的，每次打开、每次重启都会创建新实例 —— 所以补丁必须重新挂。

| 时机 | 作用 |
|---|---|
| ① 插件 `apply()` 启动扫描 | 覆盖「插件加载时已有活跃会话」的情况（通常为空） |
| ② `session/created` 监听（`global: true`） | **主路径**。会话 `enter()` 后同步触发，比 `agent/created` 早一整个环节 |
| ③ 每次 API 调用前 `sweep()` | **兜底**。任何操作前把 `ctx.sessions.list()` 全部补一遍，覆盖一切加载竞态 |

早期版本只用了 `agent/created`，而它要等异步 setup 完成才触发，导致重启后补丁漏挂、隐藏全部失效。三路覆盖后不会再有这个窗口。

### 缓存处理

`patchSession` 挂载时会先 `resetDerivedCache()` 清掉已有派生缓存；`deriveMessages` 出口还会再过滤一遍。两层保证「补丁晚挂」也能生效。

**为什么不用日志记录**：早期版本用 `session.append()` 写 `plugin:ctx-editor/op`，
漏了 `ignorable: true` 标记，会让整个会话加载失败。现在改为纯外部状态文件，
从设计上就不可能损坏任何会话。

## 规则文件格式

```json
{
  "version": 1,
  "sessionId": "session-xxx",
  "rules": [
    { "target": "<messageId>", "kind": "hide" },
    { "target": "<messageId>", "kind": "edit", "content": [{ "type": "text", "text": "新内容" }] }
  ]
}
```

## 限制

- 修改只作用于**之后的请求**，模型已经看过的内容无法收回
- 被隐藏的内容仍在磁盘日志里，导出会话看到的是原文
- 工具返回不支持编辑（只支持隐藏）
- 压缩（compaction）之后，被压缩掉的节点从 surface 消失，对应规则自然失效
- 删除不可撤销；会话正在运行时会拒绝
- 删光后自动删除整个会话是「尽力而为」的一串清理：DSH 没有公开的删除会话 API，
  插件是借 SessionStore / AgentRegistry 自己的 detach 入口触发正常关闭流程的
- 删除整个会话后，同进程里再以同一个 id 创建会话仍可能撞 `session already exists`，彻底清空需重启 DSH
- 删除整轮时，第一个轮次（含系统提示头）不能删
- 删除某轮后如果会让后续 `llm/retry` 失去它依赖的 `request/header` provider，会明确拒绝（提示与最近的 provider 不匹配）
- 如果同一条 inbox 记录里混着别人的消息，会拒绝而不是部分改写

## 兼容性

适配 DSH 0.3.0-rc.2：

- 用户消息按钮挂在 `conversation.chat.user-actions`，助手消息挂在 `conversation.chat.assistant-actions`，两个槽位都由 owner 传入 `messageId`，`sessionId` 由框架自动注入
- 编辑后客户端调用 `Session.resync()` 重新拉取事件窗口，界面立即显示新内容
- 内存编辑同时写入 `session.log[seq]` 与 `session.data.events[seq]`（0.3 中这两个数组并存），并清空派生缓存与 data 快照缓存
- 删除按钮不再挂 `turnTail`，而是放进消息操作行里（助手行 `conversation.chat.assistant-actions`、用户行 `conversation.chat.user-actions`），与编辑/隐藏同排；删除走 Host 的 `deletePartial`（带 `kind` 与 `messageIds`），删完通过 `resync()` 整窗重拉
- `turnTail` 仅作失败/中止轮的兜底入口：只有该轮没有带非空文本的最终助手消息（`closingAssistant !== true`）且存在可删模型块时才显示；条件来自 Host `listTurns` 返回的 `closingAssistant` / `modelDeletable`
- 助手行垃圾桶改走 `deletePromptOnly`（keepPrompt 语义）；用户行垃圾桶仍走 `deletePartial`（`kind: 'user'`）
- `syncAgent` 除了修正 `phase.lastTurn` / `requestSurfaceGeneration` / `runtimeContext.retained`，
  还会在日志里已经没有任何 `request/header` 时把 agent 的 `requestHeaderLogged` 复位为 `false`。
  不复位的话，下一轮准备请求会去读 `session.requestHeader()`（此时是 `undefined`）并取
  `.adapterDefaults`，直接抛 `Cannot read properties of undefined (reading 'adapterDefaults')`

## 验证

改写结果用 DSH 自己的校验器验收，而不是只看能否解析：

```js
const { createSessionFormatCatalogWithChildren } = await import(
  '@deepseek-ai/dsh-session-format-catalog'
)
const catalog = createSessionFormatCatalogWithChildren([])
const restore = catalog.createRestore(header, { recovery: 'recoverable', validation: 'current' })
for (const event of events) restore.decodeRow(event)
restore.finish()  // 结构、配对、surface、引用全部校验
```

## 工具

`tools/repair_ignorable.mjs` —— 修复早期版本写坏的会话（给缺 `ignorable` 的记录补标记）。

```bash
node tools/repair_ignorable.mjs <session.v4.jsonl.zstd> --apply
```
