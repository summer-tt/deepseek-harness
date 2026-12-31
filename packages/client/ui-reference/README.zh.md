---
description: "Web @file 与 @session 引用 source：候选项、排序，以及原子行内引用（统一的文件/会话选取）。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-reference

[English](README.md) | 中文

## 概述

通过 `@` 菜单可引用文件、文件夹和会话。菜单先列出文件，其中一组无法加载时，另一组仍可用。选择候选项或将会话拖到输入框可插入一个原子引用，复制时保留引用文本。浏览文件夹时无需关闭菜单。同一 Host 上的引用在提取上下文前由 Host 校验，跨 Host 的目标以纯文本传递。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

组合挂载本包且宿主提供 `ctx.fileReferences` 时，输入 `@` 会先列出文件，再列出会话。输入 `@@` 可单独查找会话，输入 `@"…` 可单独查找文件。单个 token 内输入 `@releasenotes` 可匹配标题中带空格的写法。可选的查询策略插件可以增加“全部”“文件”“会话”分类控件，以及 `@release notes` 这类多词引用查询；没有插件时，单个 `@` token 在空格处结束。`referenceScope` 请求可把来源限制到对应候选类别。

查询按共享搜索规则匹配标题、名称、ID 与路径：忽略大小写、字宽与变音符号，名称和标题做模糊匹配，ID 与路径按子串匹配。选中候选后，引用保留原名和目标地址，跨 Host 引用也一样。引用搜索默认使用字面与模糊匹配；拼音拼写及其他增强匹配由可选插件提供：它在 Host 上注册 `reference/search-policy` 以增强文件与会话发现，并在 Client 上增强会话筛选。本包不附带此类策略，也不加载发音词典。

只有可选插件通过 Client 的 `reference/candidate-description` bail 事件认领时，侧边对话候选才显示标记与可见的父会话标题。请求在可见列表记录了会话 `origin` 时传入该字段，并且只有在父会话位于列表且标题非空时才传入 `parentTitle`。认领返回的 `label` 放在 Host 标签与重名后缀之间；可选 `detail` 在禁用行中位于无上下文提示之后，否则位于位置与时间之前。监听器出错时会记录固定警告并保持原生描述；没有认领时，该行不显示侧边对话标记或父会话标题。这些信息只在菜单中显示，绝不改变插入的 mention 或身份。

### 选择后会插入什么

选择文件会关闭补全，并显示为带文件图标与业务色文件名的原子行内引用。目录行携带两个动词：选定 pick（点击行主体或 Enter）把文件夹本身解析为同类原子引用——文件夹图标、带尾斜杠的标签、以规范 `@dir/` mention 为序列化形式；钻取动作（Tab 或行尾 chevron）则保持带文件夹图标的可编辑路径纯文本，并让菜单在尾部斜杠处保持活跃，用户可以继续进入下一层。选定的文件或文件夹引用携带绝对路径，即列表中的路径与 Session 当前工作目录拼接的结果，因此该目录变化后发出的文本仍指向同一个文件；钻取文本仍相对该目录。Session 的目录未知，或绝对路径无法写成 mention 时，引用保留列表中的写法。包含空白的路径使用 `@"path with spaces"`，用户显式打开的引号会继续保留。

同一 Host 内，使用 `@` 或拖入会话会插入 `@[label](dsh-session-id:…)`，仅引用会话身份。使用 `@@` 会插入 `@[label](dsh-session:…)`，由 session-reference 服务在 `agent/pre-step` 读取对话快照。复制时保留引用模式。安装查询策略后，可以把单个 `@` 查询缩小到文件或会话；只有字面 `@@` 会请求快照。使用 `@@` 时，跨 Host 候选仍然可见，但无法选中。

跨 Host 选择或拖放会话时，若 Zen 提供可信的对端地址，复制和发送的文本为 `@title [DSH session target: …]`。没有可用地址时，标签显示“地址不可用”，文本带有 `[DSH session target unavailable from this Host]`。这两种写法都不会请求会话快照。

共享文件右键菜单最底部提供**添加到对话**。它将所选文件作为同类引用插入该 Session 的草稿，保留现有文字和选中内容，恢复输入焦点但不发送。引用记录解析后的绝对路径，不包含行号。打开菜单时 Session 不可编辑，或路径无法用 mention 语法表示时，此入口不可用；菜单打开期间草稿变为不可编辑时，点击会提示失败而不插入。切换界面语言时，已打开菜单的标题和失败提示随之更新。

<a id="drag-a-session-onto-the-composer"></a>
### 把 Session 拖到输入框上

从会话列表把 Session 行拖到某个输入框上，即可在其草稿中引用该 Session。指针位于某个输入框上方时，该输入框显示**引用此对话**放置目标，右侧栏的**在侧边栏打开**放置目标隐藏，因此屏幕上只有松开时会生效的那个放置目标。屏幕上每个能接收该引用的输入框都有自己的放置目标，包括在右侧栏中打开的 Session 的 Conversation。放下后，会在草稿最后保留的光标位置插入一个原子 Session 引用。该引用与 `@` 菜单采用相同的 Host 寻址规则，并以该 Session 的标题作为标签；会话列表中没有它的标题时，以其 id 作为标签。它不替换任何文字：已选中的范围保持不变，引用跟在其后。键盘焦点回到草稿，光标位于引用之后，撤销一次即可移除该引用。放下不会发送任何内容，不改变列表顺序，也不会打开该 Session。

在拖拽开始的那一刻，输入框可见、显示其草稿供编辑，且该草稿能够接收引用时，该输入框提供放置目标：除放置目标外，没有任何内容遮住该输入框的中心，该输入框没有充当工作区已被移除的空白 Session 的工作区选择器，被拖拽的 Session 在会话列表中、非空白、未归档且不是该输入框自己的 Session，没有正在进行的提交，输入框未被阻塞，并且其 Session 既未被移除，也不是不可继续的 subagent。如果在放下之前草稿不再可编辑或不再显示，或该 Session 已归档或离开列表，该输入框会提示无法引用该 Session，其草稿和焦点保持原状。

### 已发送的文件与目录引用

在已发送消息、排队行和本地回显中，`@path` 或 `@"path"` token 只有在 Session 的文件系统确认该路径存在后才渲染为文件或目录引用。确认之前，以及路径不存在时（例如手写的 `@notes`），原文保持不变；邮箱地址永远不会匹配。在同一 Session、同一次页面加载内从候选中选择并发送的路径视为已确认，因此其回显会立即显示引用。

### 失败行为

文件和会话查询分别返回结果。文件查询失败时不列出文件。会话查询暂时失败时保留列表中匹配的候选项。若 Host 明确拒绝访问，则撤回本次查询中同一 Host 的候选项。接收提示词后，若会话引用准备失败，当前轮次会终止。

点击输入框中的文件引用，可在右侧栏预览文件当前的内容。带引号路径中的空格会保留，路径按输入框所属 Session 解析。文件夹和 Session 引用保留原有的编辑行为。

可交互文件标签从自身 Session Slot 获取 `useContextMenu`，通过文件引用注册接收路径解析能力。手势发生时按当前工作区根目录解析路径，Session 工作目录不会改变引用含义。只读展示标签不安装菜单处理器，也无需 Markdown Provider。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

该 source 把候选编码保留在注册 effect 内部：`/client` 导出接口只包含插件主体（`apply`/`inject`）。

### 候选流程

同时查询文件和会话时，浏览器先显示当前列表中的匹配项，并行调用 `fileReferences/list` 和 `sessionReferenceResolver/candidates`。菜单依次显示文件、直属子代理和其他会话，排除已归档会话，并按完整会话 ID 区分同名项。直属子代理按任务、名称或 ID 匹配，普通会话还可按标题和目录匹配。解析器成功返回后，即使结果为空，也会替换同一 Host 的临时候选项。相对时间取列表的 `updatedAt`，列表中没有该项时用创建时间。进入目录后可通过面包屑返回各级父目录。

客户端会话策略在每次候选请求中通过 `ctx.bail('reference/search-policy', { kind: 'session', query, owner, limit })` 解析一次，其中 `owner` 在本插件实例内保持稳定。策略会为每个合格的列表候选或已解析候选收到 `SessionSearchFields`（只有真实标题提供 `title`，`rankText` 传入 `displayTitle`，`fuzzy` 与 `substring` 为原生字段），`match` 返回 `{ skipped, rank, score? }`，返回 `undefined` 则排除。认领的策略会替换本次请求的原生标题匹配；监听器或 `match` 失败时会记录不含查询文本的固定警告，并回退到原生索引。原有的 `skipped`、标题排名、时间、Host 与工作区排序保持不变，剩余的并列项按降序 `score` 排序，最后保持输入顺序；成功的空 Host 回复仍会清除同一 Host 的临时匹配。

可选服务 `ctx.zenSessionTargets` 负责刷新 Host 列表，用 `hostLabel` 提供可搜索的名称，并用 `locate` 解析相对输入框所属 Host 的目标地址。继续输入同一查询时，会复用刷新请求并按最新列表筛选。

候选请求要求客户端已持有该会话，并共用一个临时的 `referenceCandidates` 引用。两个发现调用都等待该会话首次历史打开成功；未持有会话或打开失败时，均不发送 RPC。候选请求的取消信号同时覆盖历史等待和两个调用，查询结束时释放临时引用。

### Session 放置

每个输入框通过 `conversation.input.overlay` 条目注册其卡片，`shell.overlay` 条目则通过文档 portal 为每个提供放置目标的 Session 渲染一个 [`DropZone`](../ui-primitives/README.zh.md#component-catalog)。只有存在已注册的输入框时，才有文档级拖拽监听器，它们随插件一同移除。`dragstart` 时，插件读取 [Session 行](../ui-workspace/README.zh.md)设置的 `application/x-dsh-session` 数据，测量已注册的卡片，并把满足以下条件的卡片提供为放置目标：包含可编辑的 `data-composer-input`，且不计放置目标时是其自身中心处最上层的元素。位于屏幕之外，或处于 `inert` 或隐藏子树内的卡片不会被命中。之所以略过放置目标，一是因为本插件测量时，右侧栏为同一次拖拽提供的[用于打开 Session 的放置目标](../ui-subagent/README.zh.md)已经渲染，并且在右侧栏收起时会延伸到输入框之上；二是因为结束未被捕获的拖拽所留下的放置目标会一直保留到下一次鼠标移动。本插件的放置目标叠放在右侧栏的放置目标之上。放下时先聚焦草稿再插入，因此编辑从草稿保留的光标位置开始，而不是从页面选区开始。在同一 Host 内拖放时，浏览器根据会话列表中的行，使用 [session-reference 语法](../../context/session-reference/README.zh.md#mention-syntax)格式化该 mention。宿主根据自己的标题投影为 `@` 候选设置标签，因此对于标题只由该列表携带的 Session，两个标签不同；mention 的 URI 相同。

### 序列化

文件选择把共享 `@path` 语法所定义的自然文本（使用绝对路径）保留为隐藏的序列化与剪贴板形式。会话引用在序列化时保留原始发送文本。

插件还向 [UserText](../ui-conversation/README.zh.md#sent-user-text) 注册文件和目录匹配器，并拥有它们的 `conversation.user.text.node` renderer。每次查询返回原文偏移之后的下一个完整候选引用，不执行文件发现；共享计算器按原文位置裁定重叠。两个节点 renderer 都订阅绑定 Session 的 `pathPresence` 键控 Hook，其背后是 `workspaceFiles/stat`：stat 成功或 `workspace-file/not-regular-file` 失败（目录、无论指向何处的符号链接或其他非普通条目）即确认路径存在，`workspace-file/not-found` 判定不存在，其他失败则保持未确认，由下一个订阅者重试。插件持有这些结果，每个 Session 与路径保留一份，并在卸载时中止未完成的 stat；选定 pick 会把其路径记为已确认。存在性不通过 `useResource` 读取 [`file` 资源](../../api/workspace-files/README.zh.md)：该 provider 在有读取方挂载期间为每个 Session 与路径保持一个 Host 变更订阅，而一次提及只需要一个结果。可交互的文件节点还通过 Injection 接收绑定 Session 的 `openFile`；导航失败时保留引用，提供局部重试／关闭对话框。目录节点仍为标签。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

以下页面覆盖建议机制、引用 seam 与输入流水线。

- [ui-input-trigger](../ui-input-trigger/README.zh.md)——该 source 注册进的行内建议机制。
- [file-reference](../../context/file-reference/README.zh.md)——`@file` seam 及其提供方约定。
- [session-reference](../../context/session-reference/README.zh.md)——`@session` seam 与准备后快照的语义。
- [Web 输入机器与 slash 流水线](../../../.agents/notes/archived/architecture/2026-07-25-web-input-machine-and-slash-pipeline.md)——引用与命令如何共享输入机器。

-----

<a id="model-experience"></a>
## 模型体验

间接影响模型体验：通过宿主拥有的提供方实现，本包的引用选择把文件指引与会话快照准备委托给它们。

#### KV Cache 影响

浏览候选项不会影响模型。选择文件或会话只会改变新用户消息的后缀，以及紧随该消息、由宿主准备的会话引用上下文；目标会话更早的历史保持不变。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>


这些限制说明引用 source 何时帮不上忙；它们是当前包约束。

- **旧版 Host** 可能不支持按子代理名称搜索。成功返回空结果时会清除同一 Host 的临时匹配项。
- **增强引用搜索是可选的**：没有 `reference/search-policy` 插件时，会话与文件搜索按字面和模糊文本匹配，不匹配拼音；没有 `reference/candidate-description` 监听器时，候选行不显示侧边对话标记或父会话标题。
- **浏览器侧不扫描文件**：Web 补全需要挂载宿主 `ctx.fileReferences` 提供方；浏览器无法回退到自身文件系统。
- **已发送引用不跟随文件变化**：路径的确认或不存在结果在一次页面加载内保持不变；之后创建或删除该路径，只有刷新页面后才会改变其引用的渲染。
- **手打的相对引用跟随 Session 的目录**：手打的 `@相对/路径`，以及选中项携带绝对路径之前发出的引用，按 Session 的当前工作目录读取；该目录变化后，它会指向另一个文件或不存在的路径。
- **放置 Session 需要可见的输入框**：窄窗口把会话列表显示为覆盖在对话之上的抽屉时，抽屉遮罩盖住各输入框，它们不提供放置目标。放置目标保持拖拽开始时测得的矩形。
- **会话搜索**仅使用元数据，不搜索消息正文或完整会话记录。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
