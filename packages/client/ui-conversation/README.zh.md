---
description: "Target-neutral 对话装配与浏览器 shell：事件和视图注册表、逐会话 binding、输入状态、slot 与临时 composer takeover。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-conversation

[English](README.md) | 中文

桌面端产品事件使用可选的[产品埋点服务](../product-analytics/README.zh.md)，不包含普通 Web 交互。

## 概述

`ui-conversation` 拥有与 target 无关的 Conversation 组装和共享浏览器 shell。它消费 Session Controller 的 `SessionEventLikeEntry` feed，通过 `ctx.uiConversation` 暴露不依赖 React 的注册表与逐 Session binding，并通过 `ctx.uiSession` 提供 `useConversation`、`useInput` 和 `inputActions` 标准 props。它还拥有按会话的持久化图片 URL 缓存：`ctx.uiConversation.imageUrl(sessionId, attachment)` 为每个附件解析一个经 Gateway 授权的浏览器 URL，并随 Session binding 释放而撤销，因此所有 Conversation target 共享一次 `session.attachment` 读取。Chat 等具体 target 位于独立包，由各自包注册 Definition、快照 builder、View 和 renderer。

## 目录

- [Conversation 组装](#conversation-assembly)
- [已发送用户文本](#sent-user-text)
- [Shell 与标准 props](#shell-and-standard-props)
- [临时 composer entry](#temporary-composer-entries)
- [模型体验](#model-experience)
- [已知限制与暂缓事项](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="conversation-assembly"></a>
## Conversation 组装

`UiConversation.events` 是 event Definition 的唯一 registry，`UiConversation.views` 是 target snapshot builder 的唯一 registry。两者都拒绝重复 key、保持注册顺序、返回幂等 disposer，并在 contribution roster 变化时重建现有 binding。`UiConversation.binding(bindingOrSessionId)` 为当前 Session Controller binding 返回 identity 稳定的 Conversation binding，不会另开事件源。View Definition 可以在 `accepts` 中列出自己接受的焦点类型；焦点是以 `kind` 区分的 `ConversationFocus` 值，例如 `{ kind: 'tool-call', callId }` 或 `{ kind: 'request', turn, step }`。仅当接受该类型的目标拥有可见的 View 条目时，Conversation 才提供对应的 Inspect 回调；Chat 直接使用这些回调，不选择目标。

`ConversationBinding.openTurn` 是对象标识稳定的只读来源：最新轮次的开始事件已加载且尚未结束时提供其编号，否则为 `undefined`。在 `conversation` retain 子要素被保留期间，观察到的轮次变化同步发布，即使没有活动视图也是如此。固定停止输入同时读取这个来源、会话运行状态和待处理交互状态。卸载会话绑定会解除其事件源订阅。

<a id="inherited-history-fold"></a>

`ConversationBinding.setInheritedHistoryFolded(folded)` 把 Session 最新的继承 `session/end-seed` 标记之前已加载的行排除在装配窗口之外，所有目标只看到标记及其后的行；标记本身保留，因此 Chat 的分隔线是第一行。`ConversationSnapshot.inheritedHistoryFolded` 报告是否有已加载的行被隐藏；标记尚未加载时设置折叠不隐藏任何行，Chat 仍提供自己更早的页。改变折叠会重新装配已加载的窗口，并在当时已加载的标记处切分；之后加载的页不再切分。侧栏对话在 tab 保留子对话期间折叠。

本包声明 `conversation` retain 子要素。只有当某个 Session 引用保留该子要素时，绑定才跟随其事件源；主视图和侧栏视图等渲染方会请求它。最后一个这样的引用释放后，如果 Session 仍有其他引用，绑定丢弃折叠结果并发布一次空结果；只要仍有引用保留连接，Session 就继续接收事件，Session Controller 只让其窗口的最后一页可见。恢复保留后，绑定对该窗口折叠一次并发布，往上翻页时逐页折叠新进入的页。

适配器把每个 `SessionEventLikeEntry` 直接交给 assembler。外层 `type` 区分持久事件与 Client-only transient event，内部 `event` 则统一公开 `type`、`seq`、`time` 与 `data`；Definition 接收这个内部 `SessionEventLike`。replacement window 可以包含两种 entry，历史 prepend 携带持久 entry，实时 append 则可以携带任一种。持久与瞬态事件使用同一组 match/start/update 接口。当前最早的 start 初始化 State；后续所有 Match，包括同一身份的其他 start，都用于更新。不消费 Assistant delta 的 Definition 对 `assistant/live-chunk` 返回 `null`。replace window 或 revision 断档从完整已加载窗口重建；连续 revision 的 append、prepend 与 Assistant settlement 使用增量组装。settlement 只删除具名 attempt 的 transient match，应用可选持久 entry，并从剩余最早的 start 重算受影响的 Context，刷新前序索引及 dependent，不替换无关 target node。没有剩余 start 的 Context 不保留 State，但其 key 和已发布节点仍保留，供后续证据复用，直到完整窗口重建；所属 Definition 可以隐藏这些节点。assembler 拥有 Context 匹配、Turn/Step location、target node 物化、target activity 和稳定 target source。`ConversationSnapshot.history` 记录当前绑定、已组装的最早序号、对账次数和可选的历史代次。`SessionSnapshot` 仍负责 Session 的生命周期。

Desktop 主视图关闭时，可以为 Session Controller 保留的那一段历史保存已完成组装的预览。下一次绑定必须取得该窗口的一次性密钥才能复用预览。如果还有待发布的帧，或有折叠隐藏的继承历史，则不会复用。事件源变化后，新绑定独立组装视图，先前读者持有的快照保持不变。

多个 Definition 可以为同一输入和生命周期角色共享只读 Match 与 Location。各 Definition 仍持有独立的 Context、State 和有序 Match 列表；Match 对象不会跨 assembler 实例复用。

注册入口接受原有可调用的 `match`，或只读的事件类型到处理函数表。Registry 在注册关系变化时复制表条目并预计算有序候选 Set。函数形式的 Definition 保持原有可调用 API，接收全部事件；表中的处理函数只接收已声明类型。修改表需要注销后重新注册。只有 `entries()` 与 `fallbackEntry()` 的旧 assembler 适配器保留原有分发路径。

所有接受的 Match 按顺序更新 State。两次 flush 之间，同一 Context 的重复更新合批发布。kind 和 id 相同时，Context 保持原有 key；传给 Definition 的 Context 快照仍为独立对象。fallback 只处理其目标上没有普通 Definition 匹配的输入。Definition 可以从 `match()` 返回 `exclusive: true`，在其目标上认领一个事件：该目标的其他 Definition 收不到这个事件，该目标的 fallback 也不运行（[语义](../../../docs/subsystems/conversation.zh.md#definition-and-typed-chat-payload)）。

Location 查询按 Turn 和 Step 编号索引 Step，因此非边界 append 不扫描 Turn 的 Step 数组。每个输入的数值坐标与解析出的 Location 共用一条私有索引记录；已发布的 Location 值保持不可变。边界更新、完整替换和向前补页使这些索引与当前时间线保持一致。

shell 选择解析出 target 或 target source 收到首个 subscriber 时，该 target 进入 active 状态。assembler 从当前 Context 对它执行一次 replace，并使它参与后续增量 flush；创建 source 不会激活 target，取消订阅也不会停用 target。

`UiConversation.groups` 为每个已注册目标注册一个可选的业务 Group Definition。它在节点物化后消费投影后的节点变化、变化轮次及已索引的目标位置，覆盖首次激活，并拥有全部分段规则与组数据。按索引读取 Turn 时保留相邻 Node 造成的分隔，使业务更新可以限制在受影响轮次和组内。assembler 先校验并安装根引用和按键索引的组快照，再发布 Node、Group 和 Location 数据来源。未分组目标保持原有路径。[分组](../../../docs/subsystems/conversation.zh.md#group-definitions)定义输入有效期、类型化注册、原子更新及渲染器职责。

Group 注册时缺少 View 目标会报错。已注册的 View Definition 被移除后，其分组计算暂停并清空已发布结果，但保留 Group Definition；重新注册该 View 后，沿现有替换流程从当前已加载时间线重建。切换 View 页签不会移除 View Definition。

target package 通过 declaration merge 扩展 snapshot 与 Location data map，再调用 `ctx.uiConversation.events.register(...)` 和 `ctx.uiConversation.views.register(...)`。target 通过 `ctx.uiConversation.binding(binding).target(targetId)` 读取其 Session-owned source。注册属于 Cordis effect，返回的 disposer 从同一个 registry 移除 contribution。共享的请求检查服务于每个 target：`ctx.uiConversation.inspectSystemPrompt(previous, event)` 将系统消息与位置替换解释为不可变的已加载 surface 状态。它按 surface 顺序拼接所有非空的存活系统节点，为连续重写只保留存活的替换位置；遇到未建立索引的更早端点后，提示词保持不可用，直到向前补页回放提供其顺序。对带章节元数据的消息，它还给出按来源划分的生效指令；对历史中的更新，还给出按来源的解读：新增、更新、清空、调整顺序、移除或未变化，并附关联通知。由位置替换（如压缩或重建的头节点）确立的提示词标记为重建，不带解读。消息引入的节点同样带有此后生效的指令；有效提示词在文本或按来源划分的指令变化时都会更新；只要仍保留不带章节元数据的非空消息，按来源划分的指令就不可用。target 自有的 Definition 独立保留历史卡片。`ctx.uiConversation.inspectRequestPrompt(previous, header, system)` 根据该有效提示词分类请求变更；普通消息与流式分片无需处理系统状态。

<a id="sent-user-text"></a>
## 已发送用户文本

引用本地会话时，空心气泡表示仅引用身份，实心气泡表示附带会话快照。点击输入框中的引用可以切换模式、打开会话或移除引用。草稿和剪贴板保留完整的引用格式。已有的 `dsh-session:` 仍然表示召回快照，`dsh-session-id:` 仅引用身份。

`UiConversation.userText` 注册同步 `match(text, from, context)` 规则。每次调用提供一个业务或 Text 候选；计算器选择起点最早的候选，仅在同起点时使用 `order` 和稳定 ID。每个调用者拥有自己的查询缓存。`Context.read(key)` 只使变化 Facts 的读取者失效，未来候选和无匹配结果在已记录的搜索范围内复用。输入和输出使用 readonly 类型，不在运行时冻结。详见 [UserText 类型](src/client/contract/user-text.ts)。

业务扩展本包 `/client` 入口的 `UserTextDataMap` 和 `UserTextFacts`，通过 `ctx.uiConversation.userText` 注册匹配器，并向 `conversation.user.text.node` 贡献 renderer。Session 作用域的 `conversation.user.text` Factory 拥有这个行内 keyed Slot。空白规则也通过同一调度器返回普通 Text 候选，trim 在同起点的边缘空白冲突中胜过 collapse。节点注册自行提供动作，`interactive` 和 CSS `ellipsis` 仍为 React Props。缺少 renderer 时显示原文片段，匹配失败时保留完整原文并报告规则错误。

Queue 预览启用空白折叠和文档边缘 trim，保留 emoji，并使用 CSS 省略而不截断输入。编辑和复制保留原文；原生附件使用独立的展示路径。

[Message quotes](../../session/message-quotes/README.zh.md) 通过相同的 UserText 扩展点注册引用匹配与渲染。 每个用户文本容器和草稿编辑器各自拥有独立的悬停卡片分组，其中的 quote 原文弹层会立即互相替换。

现有语义 `DraftSnapshot` 在 references 旁保留 quote 文本及 clipboard 坐标范围。存储接受较早的字符串和仅含 reference 的草稿；Session 切换和 Workspace 转移通过现有编辑器 runtime 保留原子 quote，发送失败时它们留在编辑器中。`inputActions.insertQuote(text, summary?)` 仅在输入框处于 plain 模式时插入非空选区；可选的 `QuoteSummary` 在输入框中替代文本显示并随草稿保存，发送的消息仍携带该文本。输入框展开引用并统一换行后，用 `quoteRanges` 记录每段显式引文在 Markdown 文本中的 UTF-16 范围。本地回显、排队消息、插话和历史消息都读取这些范围。

`UiConversation.interactions` 拥有插件对文本选择和右键手势的注册。每个注册项提供同步处理函数，其 ID 选择对应的 keyed Slot 组件；插件通过 Slot injection 机制渲染。处理函数调用 `open()` 展示，需要替代浏览器默认行为时单独调用 `preventDefault()`。Chat 提供 DOM 选区和区域内布局；机制不从 DOM 位置推断原始来源数据或 Markdown 偏移。

<a id="shell-and-standard-props"></a>
## Shell 与标准 props

在主窗口的 Hero 页面上，Host 与工作区选择器的提示跟随生效的 `hero.host.pick` 与 `hero.workspace.pick` 目录条目：可选的 Navigator 插件提供 Mac 上的 Control+H、Control+D 以及其他平台的 Alt+Shift+H、Alt+Shift+D，条目缺席、冲突或未绑定时不显示快捷键。按 Enter 确认或 Esc 取消后，焦点回到输入框。同一份草稿保留原有选区。切换 Host 后，共享草稿保留在原会话中。

远端会话只剩最近访问或草稿引用时，输入框暂停草稿订阅，待保存的修改仍按版本校验。返回时，订阅从 Host 的当前版本开始。恢复该版本中的图片不会修改草稿。如果你在草稿加载期间输入的文字与 Host 版本冲突，输入框会保留两个版本供你比较。遇到 `too-many-streams` 时，客户端按带随机延迟的退避策略重试订阅，保留进行中的写入。

临时断线时，已验证的远端会话在同一页面重新打开输入框后，无需等待 Host 响应即可继续编辑草稿文字。离线提示仅在有补充信息或可用操作时显示详情按钮。用户身份变化或共享授权撤销时，页面清除保留的内容。附件下载期间，输入文字不会移除编辑器尚未展示的文件。

可选的 Stash 插件提供 **Stash** 控件、样式、文案、快捷键、列表聚合、预览、重命名、删除，以及 Apply/Unstash 编排。安装后，插件在常驻输入栏工具行添加控件，并在 Hero 起始输入框中显示禁用预览；`Ctrl+S` 收起当前输入，输入框为空时取回最近一份，输入框已有内容时可按 `Ctrl+Shift+S` 取回最近一份，按 `Ctrl+Alt+S` 打开列表。跨 Host 传输前请核对目标。“全部”显示已授权且可访问的来源。“当前工作区”按绝对路径精确匹配，允许跨 Host 和 preset。

在列表中选择 **Apply**（`Shift+Enter`）会保留原件，选择 **Unstash**（`Enter`）会在目标保存草稿后移除原件。两种操作都会将输入框中的原稿另存为一份 Stash，均不会发送消息。来源 Host 独立保存 Stash，断开连接或失去访问权限后可能无法取回。Core 保留授权、草稿版本校验与写入互斥、附件生命周期、持久化回执确认、既有 `session/draftStash` RPC 与存储格式，以及受保护的 `claim`/复制/`settle` 传输恢复。provider 注册绑定到 Conversation 持有的取消信号：卸载或替换 provider、重新安装同一 provider 对象都会使旧 binding 和 actions 失效，Conversation 自身销毁也会取消当前注册。`StashBinding.stash(signal?)` 与 `SharedDraft.stash(target, signal?)` 接受可选调用者信号；Core 合并注册信号与调用者信号后再派发，因此在 flush 等待中或排队待派发时取消会在不发出 `draftStash` 写入的情况下拒绝，而已派发提交仍按原授权核实回执、结清 claim 或执行恢复，不会重复写入。

root 作用域的 hoc Slot `conversation.hero.frame` 在所有阶段都包裹滚动区，因此首页结束时各层不会让输入框重新挂载。它的所有者 props 提供 `hero`，仅在独立 Conversation 的空白首页时为 true。各层需让滚动区仍是 body 的直接 flex 子项，例如使用 `display: contents`。首页阶段，绘制背景的 Conversation 根元素隔离层叠上下文：层中负 `z-index` 的装饰画在该背景之上、所有 Conversation 内容之下，包括输入区的接管面板。其他阶段根元素不参与层叠隔离，未经 portal 的 Conversation 浮层仍能盖住悬浮在中栏上方的 AppFrame 元素。各层自行处理输入。没有占用者时，body 保持原样。

宽度小于 768px 时，Web 的 View 标签与页头的 20px 左内边距对齐。桌面客户端和较宽的 Web 窗口保留标签额外的 8px 左内边距。

`conversation.session.header.actions` 中的条目可以在支持弹性布局的根元素上设置 `data-header-title`，挂载期间用自己的标题替换原生面包屑。操作区与工具区、右上角控件共享可用宽度。标题设置 `min-width: 0` 后可随空间缩小，在活动计数消失后重新展开。扩展可通过 `data-conversation-title-row`、`data-conversation-header-actions` 和 `data-conversation-header-utilities` 分别定位标题行、操作区和工具区。

共享图片插槽属性将展示选择与持久化引用分开：`thumbnail` 请求完整缩放的附件列表缩略图，`compact` 请求裁剪的图片方块。每张图片可通过可选的 `label` 提供无障碍展示名称；加载和缓存标识仍使用原始附件引用。`MessageImagesContentInput` 为 root 作用域的 `conversation.images.content` Factory 增加可选的完整 `MessageImageLabels`。消息、工具及 Factory 输入显式携带视图提供的授权 `loadImage` 回调；读取和 URL 缓存仍由资源所有者负责。[ui-attachment](../ui-attachment/README.zh.md) 提供该 Factory，负责渲染与灯箱。

在粗指针设备上，composer 的草稿字号至少为 16px，以避免获得焦点时浏览器自动放大；更大的字号偏好仍然生效。

控件组的尺寸、内容、可见性或字体加载状态变化后，composer 测量展开状态下的控件组。若无法排在同一行，控制栏为模型位设置 `--dsh-composer-model-text-display: none` 和 `--dsh-composer-model-icon-display: block`；两者默认值分别为 `block` 和 `none`。模型位按内容宽度（最多 360px）参与测量，而不是按行宽比例，因此长模型名在测量中保持可见。若连图标也放不下，仍允许换行。

上下文占用率入口遵循[统计控件圆角规则](../../../docs/ui-radius.zh.md#radius-scale)。

空闲且草稿为空的普通 Session，在最新轮次以 `RATE_LIMIT`、`SERVER`、`TIMEOUT`、`TRANSPORT`、`EMPTY_RESPONSE`、`STREAM_CLOSED` 或 `INVALID_TOOL_ARGUMENTS` 结束后显示播放按钮。失败工作必须有已准入的普通用户输入和失败请求尝试。点击通过现有 Session prompt API 提交 `content: []`；已有草稿或附件仍使用发送按钮。新轮次正常闭合，使用已提交历史，并记录 `source.kind: 'retry'` 的空 `user/message`。请求被拒绝或传输失败时，草稿保持为空，错误沿用普通提交流程展示。

Session API 拥有 `conversationContinuation`，Host 准入和浏览器展示共用该投影。它从完整 Session 历史恢复资格，并在空输入继续再次失败时保留资格，不依赖浏览器已加载的历史分页。

composer 提供 `retry(failureSeq)` 处理生成失败后的恢复。输入栏通过标准 `useProjection` prop 读取 `conversationContinuation` 和 `inbox`。面向用户的操作文案为“继续生成”。

composer 在挂载、切换 Session 和解除锁定时使用共享的[文字输入框聚焦策略](../ui-primitives/README.zh.md#use-this-package)。识别出的手机和平板需要点击输入框；桌面设备保留自动聚焦。在这些移动设备上，提交清空正在聚焦的草稿后，焦点移到不接受文字输入的 composer 卡片，收起键盘并保留键盘导航位置。被拒绝的提交、保留的新草稿文字，以及已经聚焦的其他控件均保留原有焦点。移动端键盘平移页面时，[Lexical 补丁](../../../patches/lexical@0.49.0.patch)让光标滚动计算与 DOM 几何使用同一坐标系。

候选菜单未处理按键且光标位于草稿末尾时，不带修饰键的 ArrowUp 和 ArrowDown 会召回已加载的 Session 历史中用户发出的消息文本。只有草稿为空时才能开始浏览，只有草稿仍是上一次显示且未修改的消息时才能继续浏览；任何修改（包括撤销）都会结束浏览，草稿变成普通草稿，因此已输入或改过的文字不会被替换。浏览期间光标不在末尾时，方向键在当前消息内移动光标。按键时从 Session 的事件窗口由新到旧读取消息；没有文字的消息和连续重复的消息会被跳过，越过最新一条时回到空草稿。每次切换都是一次普通的、可撤销的编辑：撤销回到切换前显示的草稿。

上下文占用按钮在输入卡片下方、会话统计右侧显示圆环和百分比。点击按钮可在受布局视口约束的 CSS 锚定面板中查看 token 构成，没有统计项时也可打开；上下文用量和容量尚不可用时，按钮保持隐藏。浏览器缩放和平移时面板随页面移动，因此可以超出视觉视口。Hero 之外，这一行为空时仍保留一项读数的高度，因此会话统计和上下文用量稍后到达不会改变 composer 的高度；Hero 不显示空行。

关闭代码工作工具时，外壳仅隐藏 Trajectory；其他插件贡献的 View 仍然可用。可用 View 少于两个时隐藏 View 标签栏。在 Trajectory 激活时关闭代码工作工具会返回 Chat；已保存的 View 偏好和 Session 记录保持不变。开启后，Trajectory 恢复可用。View 所有者接收可用列表，使导航操作跟随相同的可见性。

root 作用域的 `conversation.session.header.views.actions` list 有注册项时，标签行中的 View 标签之后显示带提示框的**更多会话视图**按钮。它打开的菜单以该 list 的注册项为菜单行。每个注册项接收 `entries`（按注册顺序的头部之外的 View，含 `id`、`label`、`pinned` 与 `active`；不含 Chat）、在本 Session 选择 View 的 `onOpen(id)`、`onPinnedChange(id, pinned)`，以及关闭菜单的 `onDismiss()`。头部在内存中保存所有 Session 共用的已收起 View id 列表；标签栏不显示已收起的 View，并将已注册的 Chat 放在首位，确保它始终留在更多菜单外。插件重新加载时 Pin 选择重置，不读取旧 localStorage 值。标签栏是否显示按可用 View 计算，不按已固定的 View 计算，因此其他 View 全部收起时，标签栏和“更多”仍然显示。收起当前激活的 View 会立即隐藏其标签，但不会切走其内容。更多菜单仅包含头部之外的 View，通过 `active` 标识当前 View。头部根据 ResizeObserver 送达的标签行宽度分组，为更多按钮与内边距预留 48px，每个标签估算 120px，其余 View 按注册顺序进入更多。首次送达前所有优先展示的 View 都留在外部，因此窄标签行可能有一帧显示未折叠的标签；头部从不同步读取布局。之后的送达跟随窗口或侧栏缩放更新分组；当前选中项变化不改变顺序。标签行移除时断开观察。如果环境没有 ResizeObserver，所有优先展示的 View 都留在外部。当前 View 收起时，更多按钮高亮。每个标签按字符宽度估算文本宽度；只有估算结果超过 88px 单元格时，才通过提示框提供全名。至少保留一个优先展示的外部标签。未注册 View 的 id 保留在内存 Pin 列表中，直到插件重新加载。

输入框注册「文件」命令动作，负责其标题、可用性和原生文件选择器回调。菜单可用性与实际调用都读取已挂载输入框当前的附件接收策略。输入框卸载或锁定后该动作不可用，插件 dispose（资源释放）时移除注册。回调绑定留在输入模块内部。

输入框通过会话作用域的 `useAccess` 钩子读取所在 Session 的访问答案：访问快照不含 `session/prompt` 时隐藏发送，不含 `session/cancel` 时隐藏停止，附件接收跟随 `fileUploads/upload`。没有 Session 的输入框尚无答案，保留普通控件。发送与停止都只对按钮生效——键盘提交仍会到达 Host，由 Host 拒绝并上报失败。这些界面判断不替代 Host 授权。

`SessionInputShell` 通过私有 [DraftEditorRuntime](src/client/input/editor/runtime.ts) 为每个 Session 持有一个 Lexical editor，同时保留提交、附件选择和恢复决策。[DraftEditor](src/client/input/editor/DraftEditor.tsx) 呈现借用的 editor；InputBar 保留钩子与 refs，并通过 [view-binding](src/client/input/editor/view-binding.ts) 安装 DOM 行为。编辑器类型位于 [draft-editor.ts](src/client/contract/draft-editor.ts)，共享输入和提交类型位于 [input.ts](src/client/contract/input.ts)。编辑器后台更新会保留草稿选区，不修改文档选区或从其他控件夺回焦点；显式聚焦 Composer 时恢复其选区。`SessionInput.focus()` 在 `drop` 事件内或任何事件之外调用时同样恢复该选区，而此时编辑器原本会采用文档选区。多个视图展示同一 Session 时，获得焦点的输入框接管唯一可编辑的根节点，处理编辑快捷键和消息召回。菜单操作携带该输入框的 `composerId`，确保弹窗显示在发起操作的视图中。

可选方法 `conversationNavigation.deleteBackwardBy(target, repeat, previousStart)` 作用于当前聚焦且可编辑的输入框根节点，首页也适用。目标失效、编辑器未绑定或已重绑、失焦、根节点禁用或只读、输入法正在组词、缺少选区或 DOM 选区不在根节点内时，方法拒绝操作。非折叠选区不调用策略，直接删除。折叠光标下，方法以输入框的检测文本（每个胶囊占一个 U+FFFC）和折叠光标的 UTF-16 偏移 `end` 同步调用一次 `previousStart(detectText, end)`，再删除它返回的半开区间 `[start, end)`。策略在一次离散编辑器更新内运行，必须是纯函数，不得回调或重入编辑器，也不得保留传入的文本或偏移。策略抛错、返回异步或非整数结果、起点小于 0 或晚于光标、区间切断字素簇或 CRLF 对、或区间跨越原子胶囊时，均拒绝操作，不修改草稿也不新增撤销记录；起点与光标等长时返回 true 且不修改。区间触及原子胶囊时，必须从该胶囊起点开始，且只包含胶囊和尾随水平空白：引用胶囊和引文连同一段尾随水平空白作为整体删除；命令胶囊先删除分隔空白，到达胶囊时先选中，只有非长按按键才会删除它。运行时无法创建字素 `Intl.Segmenter` 时，只接受完全位于纯 ASCII 内容内的区间。方法接受手势时返回 true（包括草稿开头），拒绝时返回 false。调用方传入快捷键的长按重复标记；每次接受的删除都独立撤销。

草稿中的普通文字及文件、目录、Session 引用胶囊在切换 Session 和刷新后保留。公开输入方法接受文本及结构化文件引用。`SessionInput.addReferences` 在保留选区之后插入引用，形成一个撤销步骤且不替换选中文字。`SessionInput.canInsertReferences()` 读取当前的前置条件，不通知变化：输入模型释放后、提交期间、Session 已移除或为不可继续的子智能体、存在输入框阻塞时为 false，`addReferences` 执行时会再次检查。引文（quote）插入共用其中的 Session 和阻塞条件。内部恢复和工作区携带保留结构化引用。输入模型在首次对外读取前导入保存内容；React 只挂载同一编辑器并绑定现有 Conversation store 写入回调。原存储 key 兼容旧字符串，新写入保存不含运行时节点 ID 的语义快照。等待 skill 目录不会阻塞编辑：斜杠名称保持普通文字，直到匹配的目录项到达。目录到达只重匹配当前文字，不改变胶囊、选区或 Undo 历史。每个 Desktop 辅助窗口独立保存草稿和视图选择，直到窗口关闭。

普通文件和已验证的本地图片草稿通过 `draft` 引用保留 Session，设置 `connection: false`，无需保持事件连接。仅含图片的远程草稿可以在绑定释放后留在页面内存中。临时断线时，已挂载的输入框保留图片预览，文字仍可编辑。上传和发送前需要确认原用户身份和原共享授权。发送已验证的图片时会保留绑定，直到 Host 返回结果。图片凭证过期后，可以从缩略图重试上传。撤销访问权、移除图片或删除 Session 都会释放对应图片。

已认领的命令是草稿开头的一个原子 chip，认领与该 chip 同生共灭。删除参数和分隔空格不影响认领。光标到达 chip 边缘时，第一次 Backspace 或 Delete 选中整个 chip，再按一次才删除它并释放认领，参数保留为普通文字；按其他键、点击或移动光标会取消选中。在 chip 前插入文字或换行会把它还原为字面 token 并释放认领，撤销会连同认领一起恢复被删除的 chip。持久化的草稿记录 chip 的 token，刷新后命令目录解析出认领即重建 chip；在此之前先编辑了草稿则保留字面 token，Enter 仍会把它作为命令提交。所有命令和语言使用相同规则，包括 `/goal`、`/目标`、`/plan` 和 `/计划`。输入法组合输入期间，命令提示和普通占位文字持续隐藏，直到编辑器提交最终文字且对应输入为空时才重新显示。

工作区选择使用 `uiWorkspace.openWorkspace` 准备目标并提交导航。草稿内容（包括结构化引用）和附件仅在该请求仍为当前请求、且没有在途提交时，通过它的同步准备回调搬移；后续导航、所有者释放或在途提交都会把原草稿留在它的 Session 中。

主界面尚未绑定 Session 时，插件可以通过 `conversation.hero.draftTarget` 提供工作区和 Agent 预设选择。`conversation.hero.draftComposer` 提供 `renderDraftEditor` 和 `renderCommandTrigger`，插件负责保存草稿内容和选区。绑定 Session 后，常规输入框和 `conversation.hero.options` 使用选中的 Session。

本包占据 root 作用域 `main` 中的 `conversation` key。其 `main.conversation` 外壳将常驻的 `conversation.header` 放在可选 Session 的 `conversation.content` Component Factory 外。未选中 Session 时，头部仍承载根作用域导航；标题、操作和 View 标签保留在严格 Session 子组件中。Factory 拥有共享正文与 Composer，通过其标准 Hook 读取当前 Session，并公开 strict-Session `views` 与 root-scoped `widthControls` 两个局部位置。默认 adapter 渲染现有 `conversation.session` entry，主 occurrence 选择宽度拖拽条；嵌入式 occurrence 可以替换 `views`、省略拖拽条，且不渲染主 Header。每个 occurrence 都传入 `onWorkspaceSelected`，由它决定在 Hero 中选择工作区后做什么。它接收工作区和一个 `adopt` 函数：解析该工作区的空白 Session，用它替换此前显示的 Session，并在同一步、仍保留两个 Session 时以它调用 `adopt`；`adopt` 负责移动草稿。主 occurrence 把这个空白 Session 打开为主 Session，嵌入方可以自己显示它。属主不再需要的选择在不调用 `adopt` 的情况下完成；失败的选择会 reject，由属主报告失败，Hero 回到此前显示的工作区。嵌入式 occurrence 也可以传入 `headline`，用来替换 Hero 的标题与预览徽标。共享正文与 Composer 注册 queue dock 和 Todo dock。Todo dock 在 composer 上方使用共享面板 elevation；其中的行分别以共享 idle、ongoing 与 done 标记表示待处理、进行中与已完成。`ctx.uiSession.provide()` 从同一个 Session binding 物化 Conversation 与 input source，并将 `inputActions` 作为稳定标准 prop 提供。

**会话导航。** Conversation 在插件挂载期间提供可选的 Client 服务 `conversationNavigation`。`getSnapshot()` 按注册顺序返回当前已挂载 occurrence 的只读快照数组，元素为 `ConversationFocusTarget`。每个条目携带 `variant`、`content`、可选 `sessionId`，以及该 occurrence 提供的可选 `focusComposer` 与 `announceUnavailable` 回调。每个已挂载的 Conversation 内容注册自己的 occurrence，并在卸载时通过幂等 disposer 撤销；同一 Session 的主 occurrence 和嵌入式 occurrence 是两个独立条目，无 Session 的 Hero 同样可寻址。该服务不提供变化订阅，消费者在每次手势时读取 `getSnapshot()`，不缓存该数组。

**Hero 选择器导航。** Conversation 在插件挂载期间提供 Client 服务 `heroNavigation`。`preparePicker(kind, target)` 接受 `'host'` 或 `'workspace'`，为当前已挂载的主 Hero 返回一次性操作或 `undefined`。主 Hero 内容仅在空白主首页期间带有 `data-shortcut-scope="conversation.hero"`；离开该阶段后移除标记并撤销已准备的操作。准备阶段拒绝 settling 或 active 阶段、隐藏的 Hero、缺失或禁用的触发按钮、其他模态框或菜单、其他文档的目标，以及不属于此前 Hero 控件（输入框、选择器触发按钮、输入卡片或会话滚动区）、页面背景或 Hero 自身已打开选择器内控件的目标。`target` 为 `null` 时使用当前活动元素。返回的操作绑定到当前挂载的 Hero occurrence，并在该 occurrence 撤销或触发按钮不再是当前 Hero 的控件时失效；执行前会再次校验目标归属、可见性、触发按钮身份、禁用状态和打开状态，已有选择器先关闭再切换到另一个，目标选择器已打开时则关闭，并支持通过 Portal 渲染的选择器菜单。打开时记住输入框选区；通过 Enter 或 Esc 关闭后恢复输入框焦点和同一草稿选区，长按 Enter 只产生一次确认。该服务不注册键盘命令，也不自行消费选择器按键；命令所有者注册自己的快捷键，并按生效目录条目渲染提示。

`resolve(target, intent)` 按现有焦点目标规则处理当前快照，返回所属 occurrence 或 `undefined`。`composer` 与 `scroll` intent 解析负责输入框聚焦或滚动操作的 occurrence，`transcript` 仅在已挂载 occurrence 的可见 transcript 持有 DOM 焦点且焦点不在受保护控件内时成功。`describe(view)` 返回已挂载、可见且仍连接 occurrence 的实时信息，其他情况返回 `undefined`：可选 `scrollport`、可选 dockkit `paneId`（pane 或 float）、可选右侧栏 `tabId`、`composerAvailable` 与 `hero`。`focusTranscript(view)` 聚焦该 occurrence 的可见 transcript，并返回焦点是否落入其中。`scrollBy(view, pixels)` 按有符号像素滚动该 occurrence 的 transcript，限制在可滚动范围内，分派 `dsh:conversation-scroll-intent` 宣告手动滚动，并返回该 occurrence 是否接受此次滚动。`focusComposer(view)` 在确认 occurrence 已挂载且可见后，对无 Session occurrence 调用其 `focusComposer` 回调（若存在）；对绑定 Session 的 occurrence，则检查输入框可见且可编辑、Session 作用域仍有效且编辑器可用后请求聚焦，并返回是否已请求焦点或完成聚焦。服务暴露 `announceUnavailable` 供消费者报告输入框不可用，自身不会调用该回调。

每次操作都在调用时校验 occurrence：`undefined` 或 `false` 表示该 occurrence 未挂载、已隐藏、已断开或状态无效，操作绝不会转向另一个实例。消费者因此应在每次手势时重新解析、读取描述并执行操作，不要跨卸载、重新绑定或可见性变化保留 occurrence。Conversation 不注册聚焦、transcript 或滚动相关的键盘命令；这些命令、按键、序列和滚动步长属于调用本服务的消费者。可改键的 `response.stop` 命令、固定的 composer 输入条目、Stop 与 Send 按钮、原生 transcript 滚动和鼠标导航继续保留。

blank Session 保留 header 的 leading 与 corner 控件，包括右侧栏展开入口，同时隐藏标题、actions、utilities 和 View tabs。选择 Workspace 会创建这些控件所需的 Session，无需先发送消息。没有选中 Session 时，strict header 不挂载；常驻 header 在所有平台都保留与 blank Session 相同的 40px 行，因此绑定 Workspace 前后 Hero 输入卡片的高度位置不变；在 macOS 桌面上，这一行同时是窗口拖拽行。侧栏各入口仍遵循自身的数据与执行环境要求。 已开始的 Session 在可用 View 少于两个时使用单行标题栏，仅在渲染标签行时保留其高度。标题与 actions 放不下时，标题区域会裁剪它们，并在 utilities 之前渐隐其末端；utilities 始终完整可见且可点击；标题与 actions slot 中的浮层通过 portal 渲染，不受该裁剪影响。

Session Header 持有末尾的更多按钮，在 utility 贡献之后渲染共享 `contextMenu.button` factory。本包声明 `sessionHeader` 右键菜单目标 `{ sessionId }`，独立于会话行右键操作；Header 菜单提供者导入本包的 client 类型。只要仍注册有其他 Header 菜单提供者，未挂载导出插件时按钮也可用；没有任何提供者时隐藏。各提供者在菜单打开时决定自己的条目及可用性。[右键菜单](../ui-context-menu/README.zh.md)负责按钮开关与可访问性；[会话日志导出](../../session-query/session-log-export/README.zh.md)负责导出操作与全局下载弹窗。[ui-workspace](../ui-workspace/README.zh.md) 提供复制 Session ID。

View 选择规则固定：有效且已注册的持久化选择优先，其次是已注册的 `chat`，否则不渲染 View；绝不选择第一个已注册 View。Shell phase 只组合 Session lifecycle 与 active-target set，不读取任何 target-specific 快照。

Session 首次绑定或缓存的 Session 成为 current 时，shell 会在渲染前读取持久化 View 偏好，激活已注册的偏好 View 或 Chat fallback，并在后续 tab 或 focus 选择写入 store 前先激活对应 target。blank Session 仍不渲染 `conversation.view` slot；未选中的 target 不会激活。

用户拖动调整宽度之前，主 transcript 宽度为 Conversation 主体宽度的 64%，范围 680px 到 880px；嵌入式 transcript 为主体宽度减 32px，最多 880px。主 transcript 下方的输入框卡片比 transcript 宽 32px。

主 occurrence 的活跃 transcript 只在未被内容覆盖的两侧沟槽中提供正文宽度拖拽条；嵌入式 occurrence 省略这些拖拽条。View 如果绘制进沟槽，只将具体的可见元素提到拖拽条上方；透明的全宽包装层保持在下方，不会占用空白沟槽。该规则要求此元素与 Conversation body 之间不能引入中间堆叠上下文；浏览器场景固定了交付 Chromium 的行为。Chat 将该规则用于表格元素，其限定在阅读列内的工具卡片无需提高层级。指针位于拖拽条上时，滚轮仍会滚动 transcript，Ctrl+滚轮则保留为浏览器缩放手势。拖拽条滚动的是 body 内第一个 `[data-conversation-scroll]` 元素；即使有 frame 层包在外面，它也是 body 自己的滚动区。粘滞 composer 拥有完整的底部区带，该区域不是宽度调整目标；已捕获的拖拽会在该区带和沟槽中的表格下方继续，此时指示线被它们遮住。在活跃 transcript 中，即使没有 View 撑满整列，composer 也停在滚动区底部；它在所有状态下保持同一层级，高于 transcript 的吸顶标题与“回到底部”按钮，因此它向上打开的菜单会盖住该按钮；它也从不作为滚动锚定目标。无论下方是什么内容，它都保持自己的合成层，因此成为 fixed 定位后代的包含块：向 `conversation.composer`、`conversation.composer.bar`、`conversation.composer.dock`、`conversation.input.dock` 以及其他 `conversation.input.*` slot 贡献的内容，必须把 fixed 浮层 portal 到 document body，例如使用 `Tooltip` 或 `Menu` 的 `portal`，或 `createPortal`（[拖动手柄与 composer 样式](src/client/skeleton/ConversationRoot.module.css)）。

宽度拖拽条的指示线只在已捕获指针的拖拽期间跟随指针，普通悬停不改变其位置。

<a id="scrollport-marks"></a>

View 在自己的某个元素上标记 `data-conversation-overscroll="none"` 可关闭滚动区域的纵向过度滚动，标记 `data-conversation-scroll-anchor="none"` 可关闭浏览器的滚动锚定。标记只在被标元素位于滚动区域内时生效，因此 View 在自己的内容上声明这些需要，不给滚动区域写样式。

<a id="end-reserve"></a>

主 Conversation body 可以在行向末端空出一段位置，留给停在 transcript 旁边的内容，例如停靠的[会话面板](../ui-session-panel/README.zh.md#docking)。样式表在 `[data-conversation-content]` 元素上设置长度 `--dsh-chat-end-reserve` 来提出申请。滚动容器随即给末端加上 `--dsh-chat-end-inset` 的内边距，大小是所缺留白的两倍，居中的 transcript 列和输入框保持各自宽度向起始边缘移动，直到列后的空间等于预留值。`--dsh-chat-end-reserve-max` 是在列保持宽度和两侧内边距的前提下，起始留白能让出的最大预留；超出它的申请得不到任何内边距。会话面板的停靠探针根据这个最大值判断主体能否留出它的停靠位置；它在自己的样式表里本地镜像同一表达式，而不是在这里读取，因为主体上的继承阶跃值会让每次判定翻转都重算整棵 transcript。主体从滚动容器的宽度推出最大值和内边距，并把该宽度发布为 `--dsh-conversation-viewport-width`，因此它们在滚动容器、宽度拖拽条和 [Chat 侧边层](../ui-chat/README.zh.md#scroll-ownership)中的值相同。宽度、申请和最大值都注册为不继承，只存在于主体上，因此改变它们的缩放只重算主体本身。后代得到别名 `--dsh-chat-content-width`，其文本只在解析后的宽度变化时才变，以及 `--dsh-chat-end-inset`，一个继承的已注册长度，只在申请或获得的位置变化时才变；不读取内边距的子树在自己的根上把它重置为 `initial`：Chat 转录、轮次轨道、输入区座位和会话面板的各个分栏。宽度拖拽条随列移动。内边距大于零时，预留固定了列的末端边缘，因此拖动任一拖拽条都只移动起始边缘，宽度的变化等于指针移动的距离而不是它的两倍；列被拖到超过起始留白能让出的宽度时不再有内边距，重新居中。内边距立即生效。希望某次变化带动画的组件在真正移动的元素上声明过渡：本样式表在停靠探针带有会话面板的移动标记期间对滚动容器这样做，Chat 侧边层则在自己的外边距上这样做。主体用 `data-conversation-variant`（`main` 或 `embedded`）标明自己是哪种 occurrence，只应在主 Conversation 内生效的样式表可以据此限定。嵌入式 occurrence 不让位：它的最大预留和内边距都是 0。

内置输入栏通过 `conversation.input.placeholder` 为可编辑会话的空输入框提供占位提示。插件通过 chain 的选择器匹配拥有者传入的 `sessionId`。匹配的组件可渲染本地化文字或不参与交互的行内 JSX，例如 `<kbd>/</kbd>`。提示可见时，其文字用作输入框的无障碍名称。所有选择器均返回 `null` 时，输入栏按当前状态显示首页、Plan 或默认提示。选择工作区、输入受阻、会话不可用或可将排队消息送入当前轮次时，输入栏显示相应的内置提示。

内置输入栏在工具行声明 session-maybe 单位置 Slot `conversation.input.stash`。占用者收到 `{ empty, offline, preview: false, actions?, getEditor? }`：`empty` 表示草稿与附件均为空，`offline` 表示输入栏断线或临时受阻，`actions` 是可选 `stashActionsProvider` 服务返回的动作（未安装或不可用时省略），`getEditor()` 按需解析所属 `[data-composer-input]` 元素。没有占用者时，输入栏不渲染 Stash 控件，也不绑定 Stash 快捷键。`conversation.content` Factory 还以相同 owner 类型声明 `conversation.hero.stash`，在 `pendingLayout.renderStash` 内以 `{ empty, offline: false, preview: true, getEditor: () => null }` 渲染，独立的草稿历史按钮仍保留在它之外。可选的 `stashActionsProvider` 服务根据 `StashBinding` 创建 `StashActions`；`StashBinding` 仅包含 `sessionId`、`target`、`validate(row?)`、`stash(signal?)`、`restore(row, keep, signal, progress)` 和 `readPreview(row, signal)`，其中 `StashActions.stash(signal?)` 与 `StashBinding.stash(signal?)` 的可选调用者信号与旧无参调用兼容。插件通过公开的 `stashDirectory` 与 `sessions.draftStash` 负责列表聚合、来源监听、重命名、删除和预览请求，`readPreview` 负责受保护的文档解码与附件读取。`stashActionsProvider` 变化时输入栏会重新读取 provider，使热重载后的插件在输入框不重新挂载的情况下替换动作，旧 binding 的后续校验与写入也会被拒绝。`getStashActions` 仍作为兼容回调保留在 `conversation.composer.bar` 注入上，未安装 provider 时返回 `undefined`，provider 卸载或替换前创建的 actions 也会被拒绝。

插件可以通过 `ctx.conversation.blocks` 限制特定 Session 的输入。若 `supportsBanner` 为 true，设置 `presentation: 'banner'` 可在输入卡片顶部显示本地化原因。省略 `presentation` 时使用占位提示。对于带有 `allowOfflineStaging` 标记的临时断线，草稿状态栏统一显示一条提示。输入框仍可编辑，发送功能暂时禁用。Hero 页面保留已选的 Host、工作区和 preset，并禁用对应控件。

替换 `conversation.composer.bar` 的插件可以直接使用 `ComposerBarProps`。它默认使用一组固定的子插槽，内置输入栏新增插槽时，现有插件的类型仍然兼容。替换组件也可以使用 `ComposerBarProps<keyof typeof children>`，从传给 `slots.register` 的 `children` 声明中推导自己可以渲染的键。

常驻 composer 在无 Session 与有 Session 之间保持挂载。输入空白字符会隐藏占位提示；没有附件的纯空白草稿无法发送。未绑定 Session 且没有草稿插件时，同一个编辑器表面保持 inert，Workspace picker 连接 blank Session。该表面是 shell 所有的 Lexical 编辑器：引用 chip 是携带 owner 序列化身份的原子 decorator 节点（提交时经 owner codec 展开），已认领的 slash command 是携带认领的行首原子 chip，文件夹文本引用以图标前缀携带文件夹图形，草稿文字和引用语义字段由逐 Session Conversation store 持久化。QueueDock 从 Session 的 `inbox` 投影读取 `next-turn`，包含从冷状态恢复的消息，仅排除仍由本地 transcript 提交承接的 requestId。其他排队行保留正常展示和操作。Queue 操作通过 scoped `ctx.conversation` service 寻址准确的 queue occurrence；queue 预览使用 [UserText Factory](#sent-user-text)（wire 会话形式折叠为其标签），并按原始附件顺序展示本地或持久化的图片和文件。图片使用缩略图，文件使用紧凑的名称与大小卡片。纯文本行无法使用高级编辑时，在 ui-primitives 的 `InlineEditor` 中展示字面发送文本，因此重新编辑不会丢失换行。正在编辑的排队行在编辑保存前因被 agent（智能体）取走、转为 steering 或被另一个 Client 删除而离开队列时，改动过的文字会移到 composer 草稿末尾，而不会被丢弃；若 composer 拒绝接收这段文字，QueueDock 会报告编辑失败。持久化缩略图通过会话图片 URL 缓存解析。繁忙时 Enter 行为保存在 Host-backed `ui-conversation` settings namespace。 composer 键盘映射经斜杠流水线裁决触发菜单的按键——Tab 确认高亮补全项（可下钻项则下钻），Escape 与 Shift+Tab 离开菜单且不选定——其余按键交给编辑器自身。 在 Apple 平台上，Home 与 End 把光标移到当前视觉行的行首或行末，而不是滚动对话，按住 Shift 时扩展选区；光标紧贴在 quote 左侧时，End 与 Cmd+Right 走同一路径移到该行末尾。 接管键盘的浮层通过 `SessionInput.focus()` 把键盘还回来，该路径走 Lexical 自己的 focus，因此光标回到草稿原来的位置而不是开头。

- `conversation.input.queue.preview`：Session 作用域的行内 chain slot。拥有者为每条 Host 接收的排队行传入 owner props `{ message, single }`，`single` 仅在队列只有一行时为 true，计数包含本地回显。匹配的条目替换该行预览，单行时同时替换队列图标。附件、行操作和本地提交回显仍由 QueueDock 渲染。所有选择器返回 `null` 时，fallback 渲染单行图标与 [UserText Factory](#sent-user-text) 预览。
- `conversation.input.queue.summary`：Session 作用域的行内 chain slot。多条消息折叠且至少有一条 Host 接收的排队行时，owner props 为 `{ messages }`，`messages` 只包含 Host 接收的排队行，不含本地回显。匹配的条目在按钮内计数之后渲染不参与交互的内容，按钮保留原生图标、计数、发送状态和箭头。单行、已展开或仅有本地回显的队列不调用该 slot。
- `conversation.input.queue.editor`：Session 作用域的行内 chain slot。纯文本行无法使用高级编辑而改为就地编辑时，owner props 为 `message`、`value`、`onEdit(raw, body?)` 和 `renderEditor(value, onEdit)`。`value` 是完整草稿文本，包括条目隐藏的部分。`onEdit` 保存原始文本，可选的 `body` 用于空白校验，并在排队行离开队列时恢复 composer 草稿，省略时这两处都使用原始文本。`renderEditor` 接收条目显示的文本，渲染带保存、取消快捷键的 QueueDock `InlineEditor`，保存和取消按钮仍由 QueueDock 渲染。所有选择器返回 `null` 时，fallback 在 `InlineEditor` 中显示字面发送文本，因此重新编辑不会丢失换行。通过高级队列操作编辑的行会转移到常驻输入框，不调用该 slot。

启用高级队列操作后，可拖动手柄、按上下方向键或通过菜单调整顺序。编辑受支持的消息会把文字和图片转移到常驻输入框。转移失败时保留原草稿，成功时替换草稿并清空撤销和重做记录。未改动的消息保留原内容块顺序。开头的 `/` 按普通文字处理。Enter 和发送按钮将编辑后的消息加入队列。只有目标轮次仍在进行时，Ctrl/Cmd+Enter 才会插话。

编辑队列消息时，浏览器自动将恢复信息保存到当前标签页的 `sessionStorage`，把新选的图片存入浏览器的 `dsh-queue-edit-images` IndexedDB 数据库。切换会话或刷新后，可以在同一标签页中继续编辑。放弃编辑或确认送达后，页面会清除恢复信息并请求删除相关图片。关闭标签页或存储出错时，图片可能残留。清除浏览器中的站点数据会删除这些图片和其他本地草稿。如果图片无法恢复，需要先确认移除缺失的图片才能发送。发送结果不明时，可使用原请求标识查询或重试。

窄屏浏览器设置中，繁忙时 Enter 偏好的标签与控件间距缩小；Windows 和 macOS 桌面窗口保留标准间距。

普通在线草稿按 Enter 时使用已配置的投递模式，严格的 Ctrl+Enter 或 Cmd+Enter 使用互补模式，Shift+Enter 插入换行。带 Alt、AltGraph、同时带 Ctrl 与 Cmd，或 Shift 与 Ctrl/Cmd 的 Enter 保持草稿和指令菜单不变，并将 DOM 事件留给应用快捷键。Conversation 插件注册发送、换行、互补投递、命令菜单和引用菜单的固定条目，并在卸载前保留这些键位。

点击可编辑输入框内的留白时，已聚焦的输入框保留当前光标或选区，未聚焦的输入框恢复上次的光标或选区。文本选择、滚动条、控件和内嵌浮层保持各自的指针交互行为。

每次输入框提交都携带原始发生时间、操作来源、投递意图以及会话模型和运行状态快照，贯穿异步命令裁决。快照还记录会话是否仍为空白，以及会话记录的 Agent preset id。普通消息通知在引用序列化前发出一次，纯附件提交也遵循这一规则；已处理或认领的命令不发出通知。快照读取与通知消费异常不能阻断发送。在桌面端，该通知报告 `send_button_click`，携带 `is_new_session`（会话为空白时为 true）和表示 preset 类别的 `agent_preset`：`cordis` 记为 `creator`；`ptc`、`minimal` 与 `standard` 沿用各自的 id；其他 preset 记为 `other`。会话未记录 preset 时省略 `agent_preset`。不发送自定义 preset 的 id。

普通 Session 通过验证后，页面可以先将纯文本暂存到发件箱，在 Host 确认前清空输入框。临时断线期间，按 Enter 或点击发送都会保留草稿，重连后不会自动发送这些修改。同一 Session 重新确认历史后，发件箱按顺序继续投递此前已接收的消息。暂存的插话要求原轮次仍在进行。发送中断时，发件箱会等待 Inbox 或 Session 日志确认。关闭未确认的消息只会移除当前页面的副本。刷新页面或失去授权会清空暂存文字。命令和上传需要在线执行。

直接发送的消息不经过发件箱，需要等待 Host 接收。Enter 把草稿文字、引用胶囊和附件一起记入本次 attempt，composer 进入 `sending`，编辑器和附件栏只读，直到 Host 接收该提示词（以回执或带有该请求 id 的 Inbox 行为准，先到者生效）。之后才在回显渲染之前、在同一事务里清空草稿、其附件、occurrence 表和撤销历史；被拒绝或失败时 composer 回到 `plain`，草稿和附件保持不变，因此同一时刻只有一条消息在途。只读输入阶段结束时，如果焦点停在页面 body 上，桌面端将焦点恢复到编辑器，移动端则将焦点移到输入卡片，避免重新弹出键盘。用户在此期间聚焦的其他控件会保留焦点。`sendSession` 在序列化之前用投递模式注册 Session 提交回显（`session.beginSubmission`），保留图片与文件的选择顺序；Host 接收提示词后，Session 才在 `pendingSubmissions` 中公开它，并按注册时的模式与运行状态推导位置，因此空闲发送进入 transcript（文本记录），繁忙时 Queue 进入 QueueDock，繁忙时 Steer 进入 pending-steering 区域。随后让出一帧，文件和已上传的图片引用已暂存凭证；没有上传的图片（例如 continuable 子代理草稿里的图片）经浏览器原生 `FileReader` data-URL 路径编码。命令提交也用同一凭证表示通用文件，因此发送 `/goal` 或 `/plan` 时不会再次读取这些浏览器文件。提示词复用提交 `requestId`；Session 按同一 `rpcId` 关联展示接管，并仅退休回显一次。命令提交保持冻结的 `submitting` 阶段。回显以 observed 退休时，durable 图片缓存立即公开每个预览 URL，读取 admitted 附件后用规范化 URL 替换预览，并在各 URL 停止使用后撤销，同时释放文件卡；已被接收但回显未被观察到就退休的提示词会释放其附件，Session scope 销毁时会释放尚未被 Host 接收的消息的附件。选中的通用文件以及普通 Session 草稿里的图片在加入时就进入同一个先进先出的后台上传队列，发送会等到每一项都取得凭证；`maxConcurrentFileUploads` 是 Host 条目 Config 中的 volatile 字段，默认允许两个 Worker transport 同时运行，调高后立即启动排队中的传输，Conversation 服务在切换 Session 时继续持有排队和运行中的传输操作及字节进度，移除草稿会跳过排队中的传输或中止正在运行的传输。浏览器 shell 暴露 `__DSH_HOST_PATHS__` 时（桌面应用），拖入或粘贴的文件夹以及拖入、选择或粘贴的带真实路径的非图片文件会成为 `@路径` chip，chip 携带 shell 报告的绝对路径，文件位于 Session 目录内时也是如此；图片仍然上传。拖放和粘贴通过浏览器 entry API 识别目录；该 API 不可用或没有返回 entry 时，粘贴项沿用普通文件处理。文件选择器不能选择目录。引用需要启用 `ui-reference` 插件，原路径也必须仍可由模型的文件工具读取。整批文件先校验再插入，保留来源顺序和已选中的文字，引用之间有空白分隔，含空格的路径使用闭合引号。没有该桥的浏览器会拒绝拖入或粘贴的文件夹，桌面端无法获取文件夹路径时单独报错。continuable 子代理允许粘贴、拖入以及通过文件选择器选择 PNG、JPEG、WebP、GIF 图片，沿用相同的投影限制并以内联方式发送，因为 Host 只为普通 Session 暂存上传；包含通用文件、不支持的图片格式或目录的批次会在进入草稿前整批拒绝。它们的发送同样注册本地回显；continuation 请求携带回显的 `requestId`，Host 把它记录为子会话消息的 `rpcId`。

每个已挂载的 composer（包括在右侧栏打开的子代理对话）都加入同一条文档级粘贴路由。焦点不在任何输入框、文本区域或可编辑元素内时，剪贴板带有文件的粘贴会进入最近一次获得焦点的 composer；在其他 composer 获得焦点之前，或最近聚焦的 composer 当前无法接收文件时，则进入主 Conversation 的 composer。已聚焦编辑器内的粘贴仍由该编辑器处理，不含文件的剪贴板文字不会经此插入。位于隐藏或 inert 子树中的 composer（例如折叠的侧栏或未选中的标签页）不会成为目标；打开模态对话框或菜单时，只有其中的 composer 可以成为目标。没有可作为目标的 composer 能接收文件时，粘贴保留浏览器的默认处理。

排队提交的本地回显在禁用的编辑、删除、插话按钮旁显示“发送中…”；折叠后的队列在标题栏保留发送状态。匹配的 Host 队列行替换回显后，各操作按原有的纯文本内容和运行状态要求启用。仅收到提示词确认不会启用队列操作。直接发送失败时，输入框保留草稿并显示错误。发件箱会保留被拒绝或结果不明的消息供核对。Agent 接纳阶段的拒绝（`session/prompt-rejected`）显示它自带的文字；若 `presented` 表明拒绝它的插件会在自己的界面里说明，composer 不再提示。

同一 Session 绑定期间，输入框对每条临时错误只弹出一次提示。返回会话时，输入框会提示尚未展示的错误。即使文案相同，新的失败也会单独提示。重新挂载输入框时，仍会提示 Host 尚未解决的消息发送错误。

图片缩略图持续显示进度，直到消息附件和共享草稿中的图片都已就绪。上传期间，点击发送或按 Enter 即可请求发送当前普通消息一次。取消等待后会保留草稿。编辑消息、更改附件、离开当前 Session、断线、上传失败或出现草稿冲突都会取消这次待发送请求。解决冲突或重试上传后，需要再次点击发送或按 Enter。

对于刚上传的图片，输入框可以通过消息上传凭据请求[会话控制器](../../api/session-controller/README.zh.md#use-this-package)将原图保存到共享草稿中。只有上传图片的会话可以使用该凭据。跨 Host 转移草稿时仍传输图片内容。

远程连接变化时，输入框会暂停共享草稿同步，直到确认访问权限。如果无法确认新旧连接的授权连续，输入框会暂时隐藏之前的内容，等待 Host 目录更新。发生冲突时，“使用本地版本”会选取冲突发生时保存的本机文字和图片。用空白本地版本覆盖非空的 Host 草稿前，需要再次确认。

远程 Session 启用共享草稿后，带附件且有目标轮次的条件式插话会在提交手势发生时捕获已验证的提示词路由，并在等待上传期间保留该路由。Client 保留该路由并在分发前核对，中继校验并移除 `expectedRouteEpoch`，目标 Host 校验原轮次。路由缺失或变化、能力不可用、轮次已结束时会拒绝本次发送，不会回退到未经验证的投递，也不会改投其他目标，等待上传期间目标轮次发生变化会取消这次待发送。本地 Session 和普通排队发送不携带中继路由字段，重试的插话沿用原请求的路由。结果不明的旧记录若未保存路由，仍可通过安全导航离开，但远程重试会被拒绝，不会采用当前路由。

启用共享草稿的远程 Session 正在运行且草稿带有附件时，如果输入框已知无法按目标轮次插话，会在输入框内显示紧凑、可换行的提示，并提供可聚焦的“排队发送”按钮。提示分别说明当前连接不支持带附件插话、远端连接已变化以及原轮次已结束；路由恢复、移除附件或切换 Session 后会清除过期提示，且不会自动转为排队发送。只有草稿明确可提交时按钮才可用，点击后复用当前输入框的普通排队发送流程。Enter 保持繁忙发送偏好，Cmd/Ctrl+Enter 保持互补模式，本地 Session、命令草稿与队列编辑不受影响。草稿同步或附件上传失败时保留该提示并禁用排队操作；提交结果未知时保留原请求与恢复控件，不提供第二次排队操作；失去授权或切换 Session 时隐藏该操作。被分类的拒绝只提示一次本地化原因，不会因为上下文变化重复显示同一条提示词错误，会话进入空闲状态时也会给出明确反馈。

首次尝试若在接纳前被 `session/prompt-persistence-uncertain` 之外的 `session/` 错误、`prompt-route-mismatch` 或 `expected-turn-unsupported` 确定拒绝，会清除本次提交的未确认状态，让文字和附件恢复可编辑。已被拒绝的重试保留此前的未确认结果。超时、断线、持久化结果不确定以及其他失败会继续处于结果不明状态，并在本地草稿记录中保留原请求 id、版本、目标轮次和路由，供显式重试沿用。先观察到回显时，即使之后收到失败也会按已接收结算，不会重复发送。重新加载会恢复结果不明的请求及其附件且不会自动重发，之后收到已接收的证据再按现有逻辑结算。

提交结果不明时，打开其他草稿或新建空白 Session 只有在结果已稳定、Host 已确认的版本与本地完整文字和附件一致、编辑器空闲，且已保存的草稿记录仍保留原请求和已上传附件时才可离开原 Session。离开后会为返回或重新加载保留该请求身份、草稿记录和附件，且不会重发，之后收到已接收的证据再按现有逻辑结算。当提交或重试正在进行、草稿已编辑、尚未保存、正在上传、存在冲突或失去授权，或草稿记录无法读取时，导航会拒绝。显式保存、草稿更新或删除、Stash 以及提交准备保持严格 flush。

草稿历史把文字和原始附件的恢复副本保存在当前浏览器配置的 IndexedDB 中。重新加载后，如果你选择采用 Host 版本，输入框可以用与本地草稿完全匹配的完整历史副本保留本地内容。点击输入框的时钟按钮，即可将副本恢复为可编辑的草稿。恢复后会同步草稿，不会发送消息。副本在 24 小时后过期，达到容量上限时可能提前清理。每个草稿作用域最多保留 10 份，整个配置最多保留 100 份，附件去重后合计最多 128 MiB。

如果解决冲突会替换多个版本，输入框会在同一个事务中备份这些版本。合计超过容量上限时，本次备份不会写入，冲突仍待处理。请保持窗口打开，另存需要的图片后再减少附件并重试。

如果无法准备好要恢复的历史版本，输入框会保留当前内容。如果历史草稿已经出现在输入框里，但同步失败，请保持窗口打开并重试同步。重试会使用最新编辑的内容，重新上传失败的附件。需要找回恢复前的草稿时，可以重新打开草稿历史。

Send 和 Stop 按钮禁用时不显示提示气泡，轮次结束后由 Stop 切换成禁用 Send 的按钮也遵循此规则。composer 运行时，如果草稿为空或输入不可用，主指针操作保持为 Stop。可提交的文字或附件会把同一位置切换为 Send；清空或成功提交草稿后恢复 Stop。等待 Host 确认超过 250 ms 时，发送按钮显示进度。在线发件箱仅在下一条草稿为空时显示该进度。轮次仍在进行时，旁边保留独立的停止按钮。繁忙态 Enter 设置为普通 Session 与可继续 child 选择 Queue 或 Steer 投递，运行中的 Send 按钮按 plain Enter 解析出的同一模式投递；当它在普通消息草稿上可用时，其标签以该模式命名（排队发送或插话发送），因此该设置同时约束 Enter 与按钮，而 Cmd/Ctrl+Enter 仍使用另一模式；空闲会话、空草稿与 `/` 命令行保留普通的 Send 标签。它们的 QueueDock 行共享 Edit、Remove 与 Steer，空草稿也共享 steer-all 组合键。One-shot child 继续只读。Plan Mode 与 active goal 不改变附件入口。可继续 child 复用同一个主 Stop/Send 位置；创建者的在线状态不禁用输入，Host 接收失败使用普通提示词错误反馈（[inbox 控制](../../subagent/subagent/README.zh.md)）。

文件标签和可编辑的 skill 引用共用覆盖整个引用的悬停背景，并跟随输入框的行高与文字基线。首次点击立即由已注册的引用来源负责打开预览，包括双击序列的第一次点击。后续点击保留原生文本选择行为；已有非折叠选区时，指针点击不打开预览。预览不改变草稿、剪贴板文本或提交内容。

当会话被其他写句柄占用时，发送失败的 toast 提示用户退出其他正在运行的 DSH 后重试。

使用停止按钮提示的快捷键可以停止当前轮次。默认在同一输入框或会话历史区域内连按两次 Esc。如果其他操作使用 Esc 将焦点移出输入框，请在会话历史区域连按两次 Esc。插件提供的默认键位或用户为 `response.stop` 自定义的键位会取代双 Esc。移除快捷键也会禁用双 Esc。该命令调用与停止按钮相同的取消操作，保持焦点位置并保留排队消息。长按不会重复触发命令。会话有待处理的交互时，由相应控件处理。

### 控件布局

初始输入区与底部输入区的附件、发送控件共用 32px 直径及工具栏中心线。

任务面板的标题和任务文字共用一列，通过相同的前导槽对齐，不改变图标绘制。

<a id="temporary-composer-entries"></a>
## 临时 composer entry

`conversation.composer` 是通用 chain，其完整 owner currency 为：

```ts type-equiv
/** Owner values used to elect a composer takeover. */
interface ComposerChainProps {
  /** Current Session identity used by temporary business-owned entries. */
  sessionId: SessionId | undefined
  /** Current Session lifecycle state, absent without a selected Session. */
  session: SessionSnapshot | undefined
  /** Effective business-owned interaction awaiting the user in this Session. */
  pendingInteraction: SessionPendingInteraction | undefined
}
```

业务包仅可在一个 Remote waterfall request pending 期间安装 entry：

```tsx
import type { ComposerChainProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ChainSelect, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

interface Request {
  readonly sessionId: SessionId
}

type RequestComposerProps =
  PropsRuntime<'conversation.composer'> & { matched: Request }

const select: ChainSelect<ComposerChainProps, Request> = owner =>
  owner.sessionId === request.sessionId ? request : null

const dispose = ctx.slots.register(
  { name: 'conversation.composer', select },
  RequestComposer,
)

try {
  return await request.result
} finally {
  dispose()
}
```

selector 必须是 owner currency 的纯函数。非 null 返回值作为 `matched` 传给组件；`PropsRuntime<'conversation.composer'>` 提供标准 Session 与 global props。Chain 顺序仍按 `priority` 升序，再按注册顺序；首个返回非 null 的 selector 获选。Shell 会在 takeover 下保持默认 composer 挂载。Request 状态、listener、response encoding 和任何 request-specific child slot 都属于业务 package，不进入 `SessionSnapshot`，也不由 core 包声明。

`InputActions.captureInsertion()` 捕获草稿选区与版本；`insertText(text, span)` 仅在版本未变且编辑器允许编辑时，插入一次可撤销的纯文本编辑。异步消费者在插入被拒绝后负责保留结果，等待用户操作。

`conversation.input.activity` 在模型选择器与发送按钮之间承载一个控件。其 `onActiveChange` 回调将控件展开至整条工具栏并隐藏普通辅助控件和上下文用量按钮，同时保留编辑器与提交按钮。关闭活动后恢复这些控件，上下文详情保持关闭。首页输入框下方没有内容时，该区域保持收起。占用者在卸载时释放展开状态，并拥有活动专属反馈。

会话标题右键使用共享[右键菜单](../ui-context-menu/README.zh.md)，目标是被点击面包屑所属会话。可复用图片库从其 Factory 注入的 `useContextMenu` hook 获取 `getTriggerProps`。

<a id="model-experience"></a>
## 模型体验

### 手动继续请求

#### 模型看到什么

播放按钮通过现有 Session prompt API 提交 `content: []`。普通 Loop 准入记录带 `source.kind: 'retry'` 的空 `user/message`。Chat 将空重试消息显示为轻量的继续请求记录。适配器按普通消息序列化处理；该操作不添加本地化或隐藏的继续文本。待注入上下文遵循普通准入流程。

#### Token 影响

该操作不增加继续文本。空消息的序列化及封装开销取决于适配器。请求仍承担保留历史、当前提示词、工具声明以及新准入上下文的正常输入成本。

#### KV Cache 影响

空重试消息的序列化取决于适配器。前缀复用取决于当前模型、提示词、工具、注入上下文及提供方缓存策略。

## 已知限制与暂缓事项

<a id="known-limitations-and-deferred-work"></a>

- **只有已注册 target 可以渲染**——除已注册的 `chat` 偏好外，shell 刻意不提供隐式 fallback target。
- **Factory occurrence 继承渲染位置的 Session**——`conversation.content` 不接受独立寻址的 Session；该能力需要单独的 Session provider。
- **手动继续使用固定产品白名单**——支持的失败码独立于提供方可配置的 `retryableCodes`；修改自动重试策略不会扩展或缩小此操作的范围。即使默认策略不重试 `STREAM_CLOSED`，用户仍可明确发起新轮次。该错误码也可能表示协议违规，因此再次请求不保证能够恢复。
- **composer 内的毛玻璃只在 Chromium 中验证过**——docked composer 设置 `will-change: transform` 后，Chromium 中后代的 `backdrop-filter` 仍会采样背后的 transcript；WebKit 中的表现尚未验证。
- **刷新会丢弃普通草稿的附件**——只有在 Session 之间切换时附件才会保留；刷新后重新打开的输入框会提示丢失并请用户重新添加，崩溃时不会有提示。Session 未显示期间，粘贴的图片会把字节保留在内存中。
- **文档级文件拖放未经路由**——每个已挂载的附件视图都会处理文档级文件拖放，因此在右侧栏打开可继续的子代理对话时，一次拖放会把文件同时加入两个 composer；只有窗口级粘贴经过单一的粘贴路由。
- **出错的 Definition 让每次发布都完整回放**——增量 flush 失败后，assembler 回放已加载的完整窗口，以保持视图正确。若某个 Definition 在每次更新中都失败，在其 owner 修复前，每次发布都会回放整个窗口（[Window 更新路径](../../../docs/subsystems/conversation.zh.md#window-update-paths)）。
- **消息召回按纯文本读取已加载的历史**——只召回已在 Client 事件窗口中的消息，更早的分页加载后才能召回。召回只还原消息的文本块：引用 chip 以 mention 文本出现，quote 以 Markdown 出现，附件不会还原。没有文字的消息（例如只带附件的提交）会被跳过，命令不会产生用户消息，因此两者都不召回。失败的提交从未写入日志，所以不召回，草稿会保留它。


<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文——点击展开</summary>

无。

</details>
