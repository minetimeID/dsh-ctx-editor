# 上下文编辑器（ctx-editor）

在消息进入模型之前编辑、隐藏上下文条目，或者把模型思考块 / 用户信息 / 整轮从会话日志里删掉。
删光之后会话会整个消失，不会留下一个空壳。

## 安装

本包是一个标准 DSH bundle（`package.json` 声明了 `dsh.bundle.patch: ./cordis.patch.yml`，包名为 `@local/ctx-editor`，无原生编译步骤）。

### 方式一：界面安装（推荐，尤其 Desktop 桌面版用户）

1. 在 DeepSeek Harness 左侧进入 **插件（Plugins）** 页面，点 **添加插件（Add plugin）**。
2. 选择本地 `ctx-editor` 文件夹（即包含 `package.json` 与 `cordis.patch.yml` 的这个目录）安装即可。
3. 安装后在 Plugins 列表确认 `ctx-editor` 已启用。也可以打包成 `.tgz`（在本目录执行 `npm pack`）后安装该压缩包。

### 方式二：使用 `dsh` 命令安装

`dsh plugin --profile <profile名> ...` 会把后续参数转发给对应 profile 目录里的 `pnpm`，并自动把带 `dsh.bundle` 声明的新增依赖写入 `dsh.profile.bundles`，因此本包可以直接通过它安装。
**前置要求**：本机有 `dsh` CLI（CLI 版 Harness 自带，或已全局安装 `@deepseek-ai/dsh`）以及 PATH 上可执行的 `pnpm`。

```bash
# 1) Web / 普通命名 profile（例如 profile 名为 web；相对路径按你执行命令时的当前目录解析，建议用绝对路径）
dsh plugin --profile web add /绝对路径/ctx-editor
# 也可以先 cd 到仓库目录再写相对路径：
# cd /path/to/repo && dsh plugin --profile web add ./ctx-editor

# 2) Desktop 桌面版内置的 desktop profile（见下方注意，执行前先完全退出桌面端）
dsh plugin --profile desktop add /绝对路径/ctx-editor
```

**安装后生效**：

- **Web / 普通 profile**：重启对应 Harness 实例（或在下次启动时自动加载）。
- **Desktop `desktop` profile**：
  - Desktop 的 profile 必须先被桌面端初始化过一次（即先正常打开过一次 DeepSeek Harness Desktop，profile 目录里已有 `package.json`）。
  - 执行 `dsh plugin --profile desktop ...` 前请**完全退出 DeepSeek Harness Desktop**（避免与运行中的桌面进程同时改写 profile 文件），装完再重新打开桌面端。
  - 如果桌面端环境中找不到 `dsh` 命令，直接用上面的「方式一：界面安装」即可。

**本地开发（软链挂载源码目录）**：

开发时可以传 pnpm 的 `link:` 协议，把 profile 里的依赖直接链到源码目录，改动文件后无需重新拷贝：

```bash
dsh plugin --profile <profile名> add link:/绝对路径/ctx-editor
```

注意：`link:` 只是省去拷贝；`index.js` / `delete.js` 这类 **Host 端代码改动仍需重启 Harness 进程**才会重新加载（`client.js` 在带 `client-hmr` 的环境可热更新，否则 Ctrl+F5 刷新页面即可）。

**卸载**：

```bash
# 界面：插件页面找到 ctx-editor 卸载。
# 或 CLI（同样会自动从 dsh.profile.bundles 移除；desktop profile 同样先退出桌面端）：
dsh plugin --profile <profile名> remove @local/ctx-editor
```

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

### 会话右键菜单：删除会话

右侧会话栏的会话右键菜单（`contextMenus`，`target: 'session'`，`order: 700`，
排在原生「归档会话」之后，红色危险项，带分隔线）新增**删除会话**。

- **归档**只是把会话 id 放进工作区的 `archivedSessionIds` 隐藏集合：日志、投影缓存、
  规则文件全部保留，取消归档后就回来。
- **删除会话**是把 DSH 里这个会话的全部痕迹真正清掉，**不可恢复**；点击后先弹确认框。

| 数据 | 处理 |
|---|---|
| 会话日志目录 `sessions/<workspace>/<sessionId>/` | 整个目录删除（仅当目录名就是会话 id 或 `session-<id>`，否则只删日志文件） |
| 投影缓存 `storages/session_projcache/sessions/<id>.json` | 删除记录 |
| 工作区 `workspace.json` 里的成员、归档、置顶 | `detachSession` + `unarchiveSession` + `unpinSession` |
| 本插件规则文件 `ctx-editor/rules/<id>.json` | 删除 |
| 运行时（会话已打开时） | 先走 `removeSessionData` 的正常关闭流程，再删日志 |

- 会话**已打开**（live）：复用 `removeSessionData`（关句柄 → SessionStore `detach` 发
  `session/disposed` → AgentRegistry 摘除 → 清投影缓存 → 删日志目录 → 清工作区/规则）。
- 会话**没打开**（cold）：`deleteSession` 直接按 `stat`/`list` 找到日志路径，清上面这些落盘数据，
  并补发 `api-session/removed` 让已连接的客户端立刻摘掉这一行。
- 会话**正在运行**：先 `agent.cancel({ kind: 'user' })` 并等 `whenIdle()`（最多 15 秒），
  停下来后按 live 流程删；停不干净返回 `BUSY`，不动任何文件。
- 当前主对话被删时客户端清掉该会话的三个 `localStorage` 键并刷新页面；删的是别的会话则刷新列表即可。

Host 路由新增 op：`deleteSession`（参数 `{ sessionId }`，返回 `{ ok, value: { sessionId, live, notes } }`；
失败返回 `{ ok: false, error: { code, message } }`，`code` 为 `BAD_REQUEST` / `NOT_FOUND` / `BUSY` / `IO`）。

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

- 【兼容清理，仅限历史日志】`plugin:ctx-editor/op`：目标消息已随删轮消失的记录整条删掉。
  当前版本已不再写这个事件；保留清理只是为了兼容早期版本写过它的旧日志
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

### 编辑 / 隐藏：非破坏、可还原、不写会话日志文件

编辑/隐藏规则存在独立文件：

```
$DSH_HOME/ctx-editor/rules/<sessionId>.json
```

**编辑是非破坏的（磁盘原文永不因编辑被改写）**：

1. 规则文件**先落盘成功**（失败则返回 `RULES_WRITE_FAILED`，内存完全不动）。
2. 再把修改后的内容覆盖到会话内存事件数组（`session.log[i]` 与 `session.data.events[i]`，只替换内存元素、不改 seq/类型/事件数），
   并清派生缓存、`projectedMessages` 缓存以及 `sessionData` / `sessionProjections` 按视图缓存的 cell（`turnOutline` 预览立即重折）。
3. 模型侧同时有 `Session.deriveMessages()` / `deriveEventMessage()` 规则补丁兜底（`edit` 替换内容、`hide` 过滤）。

**随时还原原文**：

- 每条 `edit` 规则同时记录首次编辑前的 `originalContent`（后续多次编辑不会覆盖它）。
- 已编辑的消息操作行会出现「还原原文」图标按钮（或编辑弹窗左下角「还原原文」），调 Host `op: 'resetMessage'`
  只还原这一条并删除该条规则；Host `op: 'reset'` 仍支持一次还原整个会话的全部规则。
- 会话重开（`attach` / `patchSession`）时，会自动按规则文件里的 `edit` 规则在内存重新覆盖一次，界面与模型保持一致。

**防截断 / 防空消息**：

- `list` 的 `preview` 只截前 800 字用于显示；前端点编辑必须 `get` 拉全文成功才打开编辑器，
  拉取失败只弹提示、**绝不退回用 preview 编辑保存**（避免长文被截成 800 字）。
- 前端与 Host 双重拒绝空文本 / 纯空白编辑（`EMPTY_TEXT`），避免产生 `content: []` 被模型接口 400 拒绝。

**与后续删除的关系**：

- 删除轮次重写磁盘日志时，会把仍在的 `edit` 规则目标消息**还原为磁盘原文（或规则里的 `originalContent`）后再写盘**，
  所以后续删轮也不会把内存里的编辑内容悄悄固化到磁盘文件上；内存中仍保留编辑后的内容，仍可随时还原。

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
| ④ 压缩与辅助协调 | 见下方「压缩与辅助记录协调」：可保留的压缩摘要修剪 `shadowedSeqs`/`sourceEventSeqs`，不能保留的整组级联删除；失配的 `llm/retry` 与 `llm/retry-started` 成对级联；translator 请求/结果双向成对级联 |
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

#### 客户端投影刷新（删轮次后左侧轮次条残留）

**现象**：删掉一轮后，聊天区里那一轮已经消失，但左侧轮次导航横条（turn rail）还留着被删那一轮的刻度，点击也跳不过去。

**原因**：左侧横条由两份数据合并而成——已加载窗口的 `turnNavigationItems` 和 Host 投影 `turnOutline`。`mergeTurnRailItems` 对两边按 turn **取并集**，只要 `turnOutline` 里还有被删的轮次，就会多出一个 `anchor: { kind: 'unloaded' }` 的幽灵刻度。

Host 侧日志已经删对、缓存也清了，`resync()` 拿到的 opening snapshot 里的 `turnOutline` 也是删后的新值；问题出在客户端合并规则：

- 客户端 `ProjectionValueStore` 对 sequenced 的投影行按 **higher-seq-wins** 合并（`apply`：`seq <= row.seq` 直接丢弃；`seed` 对每个 key 复用 `apply`）。
- 删轮次后日志变短，新 baseline 的 `asOfSeq`（新 `seq - 1`）必然**小于**旧 `turnOutline` 行的 seq，于是整份新 baseline 被当成“更旧的回放”丢掉，旧值原样留着。
- `refreshProjections()` 在 `projectionLoads` 已是 `ready` 时直接返回，也不会重新拉取；即使拉了，返回的还是低 seq 的 baseline，照样被拒。
- 后续新事件的 seq 也未必超过旧水位，所以横条会一直“卡住”。
- `Session.resync()` 只重建事件窗口，明确不动投影（注释：projection state belongs to the independently reconnecting control stream）。

**修复**（`client.js` 的 `refreshAfterDelete`）：在 `resync()` **之前**清掉本会话的投影 store，让随后的 opening snapshot 以新的 `asOfSeq` 重新 seed 全部 key。

- `session = sessionsService.binding(sessionId)?.session`；`session.projections` 在运行时就是 `ProjectionValueStore`，有公开的 `clear()`（保留已订阅的 face，逐 key 触发通知，React 会重绘）。
- 只清当前这一个会话的 store；其他会话的投影不受影响。
- 顺序必须是 `clear → resync → refreshProjections`；放在 `resync()` 之后会把刚 seed 的新值也抹掉。
- 冷会话（`getSnapshot().openState === 'cold'`）的 `resync()` 是 no-op，此时不清，避免把列表带来的 `title` 等投影弄丢。
- 旧版 session 没有 `projections.clear` 时跳过，不影响删除流程。
- `refreshProjections(sessionId)` 保留作兜底（首次打开尚未就绪时有用）。

**验证**：`test-client-projection-refresh.mjs`（客户端，使用 DSH 安装包里真实的 `ProjectionValueStore` + 插件真实的 `client.js`）与 `test-projection-cache-reset.mjs`（Host，使用真实的 `SessionDataService` / `ArraySessionData`）。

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
    { "target": "<messageId>", "kind": "edit", "content": [{ "type": "text", "text": "新内容" }], "originalContent": [{ "type": "text", "text": "原始内容" }] }
  ]
}
```

## 限制

- **删除后保护头安全规则（所有删除模式统一生效）**：删完后若 surface 非空，第一位必须仍有受保护的 system/message 头（删替换型系统头后原始头浮回第一位属于安全情况；surface 完全为空也安全）。否则下一轮 DSH 新追加的 system/message 会落在幸存的用户提问后面，形成「无保护头的 system/message」——当场官方校验可能看不出来，下一轮注入系统提示后整份日志就被官方校验器与后续删除自检拒绝。这类操作一律提前返回 PROTECTED_HEAD 拒绝。
- **已损坏日志的无损修复（op: 'repairHead'）**：若历史日志已被旧版本写成「系统头前有孤儿提问」，删除确认框报「前面没有受保护的系统头」时会自动出现「尝试无损修复系统头结构」按钮（也可直接调 Host op: 'repairHead'；若会话已损坏到报「历史加载失败」根本打不开，可在左侧会话列表右键该会话，点「修复日志保护头（历史加载失败时）」直接离线修复，插件会自动把原日志备份到 `$DSH_HOME/ctx-editor/backups/` 后再写回）。它把系统头前的非系统 surface 节点原样挪到系统头之后、重映射全部序号引用，不删除任何消息、不改任何正文，并复用会话串行锁、忙检、写盘复验、缓存清理和句柄安全重开。修复后原来的删除操作即可正常执行。

- 修改只作用于**之后的请求**，模型已经看过的内容无法收回
- 被隐藏的内容仍在磁盘日志里，导出会话看到的是原文
- 工具返回不支持编辑（只支持隐藏）
- 压缩（compaction）之后，被压缩掉的节点从 surface 消失，对应规则自然失效
- 删除不可撤销；会话正在运行、维护（`phase.kind !== 'idle'`，如 `maintenance`）或 compaction 进行中都会拒绝删除
- 删光后自动删除整个会话是「尽力而为」的一串清理：DSH 没有公开的删除会话 API，
  插件是借 SessionStore / AgentRegistry 自己的 detach 入口触发正常关闭流程的
- 删除整个会话后，同进程里再以同一个 id 创建会话仍可能撞 `session already exists`，彻底清空需重启 DSH
- 删除整轮时，第一个轮次（含系统提示头）不能删
- 删除某轮后如果让幸存的 `llm/retry` 失去对应 provider 的 `request/header` 或 turn/step 坐标对不上，会把这些失配的重试标记连同配对的 `llm/retry-started` 一起级联清理，避免写出官方格式器拒绝的日志
- 如果同一条 inbox 记录里混着别人的消息，会拒绝而不是部分改写（`INBOX_MIXED`）
- 非 JSONL 存储后端（例如 SQLite，`stat` 无 `location.path`）不支持改写/删除磁盘日志：会明确返回 `NO_FILE` / `UNSUPPORTED_STORAGE`，绝不静默漏删或留下重启后复活的假删除

## 安全与并发保护（0.5.0）

- **会话级串行锁**：同一 `sessionId` 的 `edit` / `hide` / `show` / `reset` / `deleteTurns` / `deletePromptOnly` / `deletePartial` / `deleteSession` 在 Host 端严格串行执行。
- **忙碌复检**：删除在 `flush()` **前后各检查一次**忙碌状态（`agent.status`、`agent.phase.kind`、未闭合 `turn/start`、未闭合 `compaction/start`）；flush 期间状态变了也能拦住。
- **不吞错**：`sessions.flush()` 失败返回 `FLUSH_FAILED`；旧写句柄 `close()` 失败返回 `HANDLE_CLOSE_FAILED`，两者都不动磁盘与内存。
- **写句柄安全重开**：`tracker.writers` 里已是**别的句柄**时不调用 `releaseClaim`（不误删新句柄的写租约）；`persistence.open(id, 'write')` 最多重试 3 次（间隔 60ms / 180ms）并等待在飞 `closeCompletion`；彻底重开失败时返回 `WRITER_REBIND_FAILED`（`ok: false`）并提示需重启 DSH，绝不假报成功。
- **稳定定位**：前端 `turnTail` 删除传 `targetSeqs`（轮内事件的 seq）并在确认前强制刷新列表，Host 在锁内按最新日志解析所属轮次；`deletePromptOnly` 的 `messageIds → turn` 解析也挪进锁内基于最新日志执行。
- **弹窗与按钮防重入**：编辑保存中、删除/还原确认执行中，Esc、点遮罩、点取消都不能关闭弹窗；当前行操作按钮在请求完成前禁用。`list` / `listTurns` 增加 in-flight Promise 去重，打开聊天页时几十个按钮并发挂载只发 1 次请求。

## 压缩与辅助记录协调（`reconcileAuxiliary`）

删除轮次或局部消息与压缩记录重叠时，以前会直接在 `remapEvent` 阶段抛 `DANGLING_REF`。现在按官方 `Relationships` 规则预先协调并循环到不动点：

1. **完整压缩括号组**（`compaction/start..end` 及组内 summary/prune、紧随的 `compact-checkpoint` 摘要 `user/message`）：
   - 若组内事件未删、摘要 `user/message` 的 `surfaceOp` 边界幸存、修剪后的 `shadowedSeqs` 与 `sourceEventSeqs` 非空 → **修剪保留**：只剔除被删 seq，并把 `shadowedRange` 同步到幸存序列首尾（与官方要求的「当前 surface 切片精确等于 shadowedSeqs」一致，已过官方校验）。
   - 否则（例如边界提问被 purge 删掉）→ **整组级联删除**括号、summary、摘要 `user/message` 和 end。
2. **括号外独立**的 `compaction/summary` / `compaction/prune` / checkpoint `user/message` 单独按同样规则修剪或删除。
3. `selfCheck` 与官方 `Relationships` 对齐：普通 append 的 system/developer/assistant/tool 事件仍严格检查 `turn/step`；**替换型裁剪 `tool/result`**（`surfaceOp: replace`）只要求落在打开的轮内，不再误报。
4. `workspace/changes` 若其 `data.turn` 对应的轮已被删除则级联删除。

## 兼容性

适配 DSH 0.3.0-rc.2：

- 用户消息按钮挂在 `conversation.chat.user-actions`，助手消息挂在 `conversation.chat.assistant-actions`，两个槽位都由 owner 传入 `messageId`，`sessionId` 由框架自动注入
- 编辑后客户端调用 `Session.resync()` 重新拉取事件窗口，界面立即显示新内容
- 内存编辑同时写入 `session.log[seq]` 与 `session.data.events[seq]`（0.3 中这两个数组并存），并清空派生缓存与 data 快照缓存
- 删除按钮不再挂 `turnTail`，而是放进消息操作行里（助手行 `conversation.chat.assistant-actions`、用户行 `conversation.chat.user-actions`），与编辑/隐藏同排；助手行删除走 `deletePromptOnly`（保留提问）、用户行走 `deletePartial`（`kind:'user'`，只删提问）；删完先清客户端投影 store 再 `resync()` 整窗重拉
- `turnTail` 仅作失败/中止轮的兜底入口：只有该轮没有带非空文本的最终助手消息（`closingAssistant !== true`）且存在可删模型块时才显示；条件来自 Host `listTurns` 返回的 `closingAssistant` / `modelDeletable`
- 助手行垃圾桶改走 `deletePromptOnly`（keepPrompt 语义）；用户行垃圾桶仍走 `deletePartial`（`kind: 'user'`）
- `syncAgent` 除了修正 `phase.lastTurn` / `requestSurfaceGeneration` / `runtimeContext.retained`，
  还会在日志里已经没有任何 `request/header` 时把 agent 的 `requestHeaderLogged` 复位为 `false`。
  不复位的话，下一轮准备请求会去读 `session.requestHeader()`（此时是 `undefined`）并取
  `.adapterDefaults`，直接抛 `Cannot read properties of undefined (reading 'adapterDefaults')`

## 验证

删除/局部删除的结果全部经过 `selfCheck`，测试还会用 DSH 官方校验器验收。测试套件（位于 `_ctx_editor_feasibility/`）：

- `test-partial.mjs`（32）、`test-keep-prompt.mjs`（142）、`test-head-replacement.mjs`（49）
- `test-route.mjs`（44）、`test-route-keep-prompt.mjs`（38）、`test-route-head-replacement.mjs`（19）、`test-route-delete-session.mjs`（34）
- `test-client-projection-refresh.mjs`（26）、`test-projection-cache-reset.mjs`（18）
- `test-planner-compaction.mjs`（19）：合成 compaction 括号 + 独立 prune，验证修剪/级联及官方校验器全过；真错位 step 负向测试；`turnsAtSeqs` 稳定定位
- `test-host-safety.mjs`（45）：maintenance/压缩忙拒删、flush/close/rebind 失败与重试、租约保护、串行锁并发、非破坏 edit/还原/空文本拒绝/规则写失败回滚/删轮不污染磁盘原文
- `test-client-ux-safety.mjs`（37）：全文拉取失败不开编辑器、3000 字全文不截断、空文本本地拦截、保存/删除中禁止 Esc/遮罩/取消/重复提交、in-flight 去重、`targetSeqs` 传递、还原按钮链路

- `test-head-order-repair.mjs`（18）：keepPrompt/无头 surface 保护头护栏、`repairOrphanBeforeHead` 无损重排修复（含引用重映射、消息零丢失、官方校验器认证）、`op:repairHead` 路由端到端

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

`tools/repair_ignorable.mjs` —— **仅限早期版本（0.1/0.2）写坏的旧日志**（当时写过 `plugin:ctx-editor/op` 且缺 `ignorable: true` 标记，导致 DSH 以 `unknown event type` 拒绝加载）。当前版本不再写这类事件，正常会话**不需要**运行此工具。运行前请备份原文件。

```bash
node tools/repair_ignorable.mjs <session.v4.jsonl.zstd> --apply
```
