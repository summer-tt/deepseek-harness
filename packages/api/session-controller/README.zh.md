---
description: "Host 与 Client 会话控制：创建、恢复、提示、跟随历史并投影实时会话状态。"
kind: "package-reference"
---
# Session Controller

[English](README.md) | 中文

桌面埋点遵循[产品采集策略](../../client/product-analytics/README.zh.md)及其启动时开关，不包含 Web 使用情况。

## 概述

`@deepseek-ai/dsh-api-session-controller` 拥有 Host 的 `ctx.sessionController` 服务，以及生成的 Client `session`、`skills` 和 `fileReferences` Remote namespace。它提供 Session 生命周期与历史、Host generation 模型目录、人工后台任务终止、工作区路径打开、用户可调用 skill（技能）发现和 Agent（智能体）范围的文件引用。当 Client 需要按 Session 寻址的操作时，请通过 API Gateway 使用它。

## 目录

- [使用本包](#use-this-package)
- [Client 引用](#client-references)
- [会话媒体引用](#session-media-references)
- [配置](#configuration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

提示重试按首次已提交入队记录中的请求标识去重，消息被领取或删除后仍然有效。异步附件准备结束后再次检查，因此并发重试只接受一条输入。接受确认入队，不代表执行或完成。

控制器通过可选服务方法 `agentPresets.presetForSession(session)` 读取 Session 已记录的预设。null 结果表示未记录预设；服务缺席表示控制器无法获知预设身份。

历史页与 follow opening 快照为每个持久 Session 事件携带一条 `{ type: 'event', event: SessionWireEvent }` record。Client 把每条已接受 record 保留为一个持久 `SessionEventLikeEntry`；Assistant token 边界保留在 `assistant/message` 或 `assistant/attempt` 的紧凑流内。工具参数、结果内容、失败信息和 `tool/result.data.meta` 原样通过；控制器不解析工具定义、不运行展示转换器，也不附加 UI 数据。

Client journal 在发布 follow 快照、live entry 或历史页之前验证当前 Session 事件 envelope。它复用浏览器安全的 Session validator，检查必需的 surface marker、精确的 replacement endpoint、更早且唯一的 source seq、内嵌 Assistant 提供方元数据、request header 可选字段的省略规则以及工具错误一致性。无效 record 直接失败，不删除字段或归一化；范围成员与来源存在性仍由 Host 的持久日志检查。

每个 endpoint 都声明自己的激活策略。对冷 Session，列表只读取持久化 header 与 projection cache row，绝不调用逐 Session stat 或打开冷 Session body。已接入 Session 从其内存日志生成摘要。当前格式 cache identity 可以提供全部列表 hint；生命周期匹配的 predecessor cache 只能提供版本兼容的 title，作为可能过时的展示事实，绝不能作为权威 fold seed。搜索、历史页、日志跟随、skill 发现和工作区路径打开可以在不激活 Agent 的情况下检查 persistence；`canOpenWorkspacePath()` 无需指定 Session 即可报告原生打开能力。取消要求 live 状态；queue 变更、模型、重命名、prompt 和文件引用操作可以解析或恢复普通 Session。提示词会在解析 Agent 或追加 Session 事件前，拒绝既没有非空白文本也没有附件的 content。prompt 准入从注入的 [`fileUploads`](../../client/file-upload/README.zh.md) Host 服务取得不透明凭证，在把完整有序内容列表交给 `ctx.attachments` 前解析每个属于同一 Agent 的凭证。凭证指向一个暂存文件或一张暂存图片；图片凭证与编码图片一样要经过图片输入检查。`requestId` 已进入 queue 或日志时，prompt 重试直接返回原来的接受结果，不会重复插入消息。只有 create 与 fork 会直接创建新 Agent。该服务把同一套感知 preset 的恢复策略和由 `origin: 'subagent'` 确定的 subagent ownership fence 同时用于自身方法，以及其他 Remote namespace 使用的 Typert Agent 与 Session lookup。Queue 变更只有一个狭窄例外：当前 projection identity 为 continuable 且来自自身非 seed suffix 的在线 child，可以在两个 inbox 目标上使用普通 Edit、Remove 与 QueueDock Steer action。One-shot、缺失、未知、损坏、仅含 seed identity 或冷 child 继续被拒绝，且不会恢复。skill 目录优先使用已有 live Agent 的有效工作目录与限定范围内的注册表。冷态列表使用投影中的当前目录，依次回退到记录的起始目录与配置的默认目录。它保留 preset 常驻 scope，不会激活 Agent。经过鉴权的文件交付路由通过 `workspaceDesktop()` 获取提供服务的 Host 名称和文件管理器行为。`openWorkspacePath({ path, action: "reveal" })` 将文件管理器导航委托给原生适配器；省略 `action` 时按文件类型关联打开，包括 HTML 和 SVG。两种操作都要求当前文件系统将请求的 Host 路径映射到同一个规范进程路径；无法映射的远端路径会在执行原生命令之前被拒绝。 `session.projections` 正常读取准确基线，包括当前格式的冷日志，返回 `kind: sequenced`。只有需要迁移时才返回不带 `asOfSeq` 的 `kind: migration-required` 提示，缺少的键保持缺席。Session 不存在时返回 null。Fork 调用者可设置 `allowMigration: false`，在源历史需要迁移时收到 `session/migration-required`；省略则保持自动迁移。Client 通过 `projectionsBySession` 暴露共享值和显式读取状态，由领域选择自身的 key。Session 列表摘要携带 `agentAvailable`，通过已有摘要与状态事件更新，与持久化 projection 相互独立。有序读取与实时 projection 帧使用相同的序号排序规则；缓存读取只补充提示，不替换有序值。

每个 Remote 端点都受访问控制：principal 不是 owner 的 Peer 只有在本次调用访问的每个资源上，该 principal kind 在 [`dsh-api-remote-access`](../remote-access/README.zh.md) 中的 policy 都有某个 binding 授予列出该 action 的 role 时，才能调用该端点（[Peer 身份属性 Agent Note](../../../.agents/notes/implemented/architecture/2026-10-12-peer-principal-and-remote-access.zh.md)）。控制器注入 `remoteAccess`，并经 `typert.resources` 为 `session` 资源种类登记默认 resolver。它读取具名 `sessionId` 参数，否则读取第一个对象参数的 `sessionId` 或 `address`；无关字符串参数不指明 Session。对象同时包含 `sessionId` 和 `address` 时无效，即使两者指向同一 Session。`session/events`、已弃用的 `session/page`、`session/observeEvent` 与 `session/follow` 使用该 resolver：对普通 Session 地址读 `address.sessionId`，对 subagent 地址读 `address.childSessionId`；父会话的访问权是否覆盖其子会话由 policy 决定。`session/projections`、`session/observeProjections`、`session/state`、`session/observeState` 与 `session/wait` 从 `request.sessionId` 读取会话资源，因此每次调用与订阅都只点名它可读的会话。`session/list`、`session/search` 与 `session/control` 不读取资源，其调用访问 `global` 资源，需要 `global` role；对非 owner 调用方，`session/list` 只返回其 Session 被 `ctx.remoteAccess.allows()` 按同一 action 允许的行，`session/search` 只返回这类 Session 的命中，`session/control` 也只返回这类 Session 的 baseline projection 与 projection 帧，因此该 action 也要列在 `session` role 中；owner 的结果不过滤。`session/prompt` 在其 Remote 方法内构造持久的 `user-rpc` 消息 source，且只为非 owner 调用方记录经 `principalOf(this.ctx.invocation)` 读取的 `principal`；不带 `principal` 的 source 属于 owner。

`events` 从一个持久切点读取一页时间正序的记录，返回记录、`hasMore` 和包含末项的 `cursor`；省略 `throughSeq` 时选取观察到的日志末尾，兼容的 `page` 方法提供同样的读取，但入口已弃用。`events`、`observeEvent` 和 `follow` 接收 Address，投影和状态操作接收 Session ID。分页读取与 Follow 开场会校验传入的 Address。纯 `observeEvent` 和 `observeProjections` 订阅既不获取 Observation，也不确认实体存在：其 `ready` 帧不携带快照游标。

列表行在状态可用时携带 `formatStatus`，Client 无需请求其投影即可识别需要迁移的 Session。

Host 仅在配置的工作时间片耗尽时，于完整条目之间让出事件循环；剩余工作较少时直接返回，不强制让出。每行及每次让出之后检查请求取消，取消时拒绝返回部分结果。每行同步计算；列表不承诺跨 Session 的统一快照。已经进入冷态队列的 Session 若在让出期间接入，仍返回缓存行：Client 对进行中请求的变更重放会纠正其可用性，带序号的投影会覆盖缓存提示。已接入 Session 的摘要通过 `sessionListMetadata` 投影句柄读取是否为空和最后一次提示词的最近活动时间，其投影提示携带通过 `snapshot` 计算的每个摘要 key。已接入 Session 的首次摘要在其完整内存日志上计算这些投影，之后的摘要增量推进；这次计算在单行的同步工作内进行，`listWorkSliceMs` 无法切分它。

Client 列表行和驻留 Session 使用当前 `sessionListMetadata` 投影纠正过期的空白会话提示；最近活动时间取摘要时间戳与投影中最后一次用户提示词时间的较晚值。当 SessionManager 在列表行到达前创建实例时，会使用已保留的该 Session 元数据对账空白状态。因此，即使旧列表响应仍将已有对话标为空白，新会话操作也不会复用已经打开过的对话。Host 通过新增事件或刷新列表重新列出已移除的 Session 时，已打开的对话会清除移除标记，并采用新的运行状态。单独的状态事件无法恢复已移除的 Session。

`session.create` 返回一个用于新对话的 Session，响应指明实际使用的 Session。请求指明的 `sessionId` 在满足以下条件时被复用：仍为空白（尚未开始任何轮次）、属于请求的目录、是请求的工作区中未归档的成员，且未被其他写者占用；活动 Session 原地复用，持久化 Session 被恢复并持续持有其写锁。被复用的 Session 运行请求的 `agentPreset`，请求未指明时运行配置的默认 preset：不解析它记录的 preset，变更在 Agent 发布前记录为 `agent-preset/selected`。指明的 Session 若已开始、不满足工作区归属，或被其他写者占用，则保持不变，改为新建 Session。没有对应已存储 Session 的 `sessionId` 成为新 Session 的标识。指明其他目录中的 Session 返回 `session/conflict`，指明由 subagent 路由拥有的 Session 返回 `session/agent-busy`；这两项检查先于 preset 解析。指明同一标识的创建请求按到达顺序执行，preset 解析也包含在内，每个响应报告其自身请求完成时该 Session 运行的 preset。`session.list` 根据缓存元数据列出持久化空白会话，不打开冷日志正文。

已订阅会话事件的客户端可以在 `session.list` 请求中指定 `incrementalRelay: true`。对于响应中 `deferredRelayServers` 列出的 Host，客户端保留已有会话，并通过事件流接收新增和删除。其他 Host 仍按完整列表刷新。

当响应声明支持 `relaySnapshotVersion: 1` 时，客户端立即展示首次返回的列表，并携带当前窗口的 `relayEventClientId` 确认该版本。每次建立新连接时独立协商。缺少任一字段时，客户端继续使用单条会话事件。

客户端收到 `api-session/relay-snapshot` 后，将单个 Host 的主会话与实际持有的列表逐项核对。只有完整快照才能移除未列出的会话。子智能体会话及读取期间发生变化的会话保持不变。客户端忽略过期或重复的版本、路由已挂起或已撤权的快照，以及包含重复 ID 或其他 Host 的 ID 的整批数据。

Client 列表刷新保留未变化的行对象，并在顺序和值均相同时复用条目数组。每行的 `retainedBy` 包含正数的本地引用来源计数，Host 元数据刷新不能覆盖它们。缓存成员检查使用每次刷新构建的 ID 集合，因此对账成本随当前列表和保留缓存的规模线性增长。 Host 摘要更新会替换运行状态与 Agent 可用性；本地 create/fork 响应只补充已有行缺失的元数据。普通 Session 被移除后，仅在目录仍有子项时保留其投影 store。

后台 job 的名册行与观测流属于 [`dsh-api-job-controller`](../job-controller/README.zh.md)；控制流只承载投影。

投影读取独立于其值保留加载与失败状态。重连会取消上一连接的读取，并重新加载已请求的投影；实时成员更新通过 control stream 到达。父 Agent 可用性来自 Host 摘要，在收到对应摘要或成功的列表 baseline 前保持未知。地址查找直接解析投影中的子项，不会选择它们或创建 scope。

已受理的提示词与已观察到的运行，会使客户端展示转换跨列表刷新、重连及 Session 对象替换保留。Manager 按 Session id 保留这些观察；它们不证明持久历史已经产生。草稿、投影存储和侧边栏展示规则保留原有行为。[blank 回退修复决策](../../../.agents/notes/implemented/bug-fix/2026-09-15-client-session-blank-reconciliation.zh.md) 定义保留期限及迟到响应处理。

Client 适配器提供 `SessionEventStream`，即绑定到一个普通 Session 或 direct subagent address 的 Gateway `RemoteJournalStream`。它在读取首个 page 前打开 follow，发布连续的 `replace`、`prepend`、`append`、`history-append` 与 `settle-assistant` 变更，并通过 tail page 修复重连或 seq 缺口。向后分页有两个动词：`loadOlder()` 拉一页按轮次开头对齐的历史，而 `loadThrough(seq)`——轮次跳转加载器——按轮次开头对齐页面循环拉取直到窗口覆盖目标 seq，重复调用会下调共享目标，遇到无进展的页即停止，忙碌状态复用同一个 `loadingOlder` 快照位。Web 适配器显式选择接收无 cursor 的 Assistant frame：每个 opening 携带活跃 attempt 的 `startedAfterSeq`、`nextIndex` 与紧凑 stream，每个 stream member 都成为排在持久 cursor 之间的 Client-only `assistant/live-chunk` 条目。Host 会随该 baseline 捕获 follower 本地到达序号，并抑制该 cut 及之前的 buffered frame；replacement Agent 可以从 revision 一重新开始。活跃 opening 之后到达的持久 `assistant/message` 或 `assistant/attempt` 只有在其 seq 晚于 `startedAfterSeq` 且轮次与步骤匹配时才会保持暂存；匹配的 end type、seq 与 index 会发布持久条目。成功消息的瞬态 row 保留到所属 `step/end`，让待派发工具的身份持续可用；失败或中断的 settlement 立即移除对应 row，同一步骤中更早的 retry 仍然保留。已知 attempt 的 revision、密集 index 或 settlement 缺口会重新打开 follow；若 controller 错过 start，则忽略 unknown-attempt frame，并正常发布其持久 settlement。Abandoned end 会发布不含持久条目的 settlement delta，使瞬态 row 立即退出。持久缺口修复 page 不携带 Assistant baseline，因此 held notification 会重新打开 follow 一次，以取得配对的 page 与 baseline。每条历史 record 只覆盖自身的事件 seq。业务、persistence 或无法恢复的连续性错误会终止 stream，只有物理载体断开才触发自动恢复。`SessionControlStream` 是 Gateway `RemoteSnapshotStream`；每代都以完整的进程本地 baseline 开始，因此重连会替换 projection 状态，而不会把瞬态值当作 durable event。每次 Host generation 就绪时，同步的 Client 订阅会先清除保留的投影值及其水位，再刷新查询并重新打开 control stream，其中也包括 control baseline 中没有列出的 Session。首次 control stream 会等待 generation 就绪，确保其 opening 值不会先于旧状态清理到达。上一代尚未完成的 list 响应无法重新发布这些值。同一 generation 内，延迟到达的 control baseline 不能覆盖或清除较新的 sequenced 值，无论它们来自活 Session 的 list block、history page 还是 frame；冷 Session 从 projection cache 看出来的 cached list block 则不论水位都让位于建连 Session 的 baseline。持久 `inbox` 投影通过与其他投影相同的冷读取和重连路径传输两份待处理列表。Client Agent 上下文提供独立 [`fileUpload`](../../client/file-upload/README.zh.md) 服务使用的身份；Session 对象提供生命周期、prompt、queue 与历史操作，不提供文件传输。

Session 对象还承载本地提交回显：`session.beginSubmission` 在调用方序列化与发送提示词之前登记一条回显，Host 接收该提示词后，Session 才把它公开在 `SessionSnapshot.pendingSubmissions` 中；`prompt` 的回执和带有该请求 id 的 `inbox` 行都能表明已接收，以先到者为准。因此会话 UI 从接收起显示消息，直到它的持久条目渲染出来，Chat 和 QueueDock 也从对应的 Inbox 行到达起就把它排除。新会话从空白进入 engaging 也发生在这次接收时。回显按顺序存放图片预览与持久文件引用。Session 根据当前运行状态与请求的投递模式推导其 `transcript`、`queued` 或 `steering` 位置，并保留该位置直到展示接管。提示词的 `requestId` 是关联标识：Host 把它回显为 durable user source 的 `rpcId`，`inbox` 投影中的待处理消息也保留同一 source。排队回显在队列接受后延迟一个动画帧退休；Chat 回显遵循下述入档规则。尚未入档的回显在带标识的提示词失败或被放弃时立即退休。销毁时保留已观察到的入档结果，其余未结算提交按 failed 退休。接收时触发一次 `onAccept`，与公开回显处于同一次更新，让发送方与回显同时结算输入框。每次退休恰好触发一次 `onRetire`；observed 退休还会携带有序的持久附件引用，让发送方释放或移交已发送的附件。回显只存在于 Client 内存；刷新与重连只从持久事件重建会话。


正常在线时，transcript 与 steering 回显在 Inbox 接受与领取期间留在 Chat，直到持久消息到达。本地 Chat 消息入档后，其身份保留到 Inbox 水位覆盖 next-turn 或 next-step 领取序号：Chat 已显示真实 Node，而 Chat 与 QueueDock 排除匹配的旧 Inbox 行。其他排队消息照常显示。新的 follow 基线会将已有接收回执的回显按 observed 撤去，使用已接受的附件引用完成结算；尚未确认接收的提交继续保留。待处理或已入档的消息随后由 Host 数据呈现。在领取与入档之间重连时，气泡可能短暂消失；撤去回显只确认接收，不代表执行或失败。

面向用户调用的 `skills/list` 元数据包含胜出提供方可选的指令文件 `path`。输入框可据此预览文件，无需加载每个 skill 的正文或激活冷态 Agent。

Host 插件可在创建 Session 前调用 `ctx.sessionSkillCatalog.previewDraft(request, signal)`。可选的 `agentPreset` 选择当前已挂载的 preset，省略时使用新 Session 的默认 preset。可选的 `workspaceId` 选择已登记的规范化目录，项目结果仅包含真实路径位于该目录内的 skill 文件。省略 Workspace 时只返回用户 skill。结果仅包含符合条件的胜出名称及其 scope，并要求 preset 支持原生 `/name` 调用。失败使用固定错误码和消息，不带提供方的诊断详情。

Fork 将 `atSeq` 选定的含边界事件前缀（包括开放轮次内的截点）复制到不带 `parentSession` 的独立 Session。客户端占位项同样省略 `parentSessionId`；列表缩进仅适用于 subagent 来源的行，历史普通 fork 即使保留父 ID 也不缩进。工作区绑定及可选标题递增使用本次操作选定的源会话；递增时会跳过其他由 Host 列出的标题已使用的编号。子会话在合成的 fork 结果和结束事件之前记录继承标记。省略 `atSeq` 时选择最近已结束轮次及其独立尾部，在下一轮次或排队输入之前停止；不存在的事件会被拒绝。聊天操作选择已结束轮次。

恢复会话时若已有写句柄占用，返回 `session/writer-held`，并携带会话 id；其他恢复失败仍返回 `gateway/internal`。

`loadThrough(seq)` 在共享目标被覆盖或加载结束前私下保留较早页面，随后把成功取得的页面按顺序作为一次前插发布。历史加载期间实时事件仍然可见。后续页面失败时保留已成功取得的部分；历史窗口被替换时丢弃被替换窗口的暂存页面。普通 `loadOlder()` 准备并消费 Host 选取的一页；传入 `{ deferConsumption: true }` 时保留这一页，直到 `consumeOlder()` 同步发布。暂存页阻止重复普通请求，但不阻止实时事件。`historyLoadStatus` 区分 `idle`、`loading`、`pendingConsumption` 和 `error`；`loadingOlder` 从 `loading` 派生，包含 Turn 跳转。失败和无进展页面允许明确重试，不伪装成历史耗尽。`historyWasPartial` 在客户端 Session 生命周期内记住可见窗口曾不完整，重连保留，但不持久化呈现状态。

已认证的 Web 页面在内存中限量保留最近确认的历史与阅读位置，按 owner、所配对的 Host 和完整 Session address 隔离。切回命中的 Session 时会重新打开 `follow`，并复用等值的记录，无需发布历史更新。Client 用 `history-append` 通知补回的历史后缀，用 `append` 通知实时记录。缓存的历史窗口不包含 Assistant 临时内容或待确认的发送状态。远端路由必须先通告支持权威快照和授权变化，Web 页面才会缓存该路由的历史。

Web 页面最多缓存 12 个非活跃 Session 地址。每个地址能缓存多少历史取决于估算体积。默认估算权重上限为每会话 20 MiB、每页面 200 MiB，其中预留阅读位置的空间。窗口超限时，缓存优先保留从 Turn 起点开始的连续后缀，并标记还有更早的历史。如果最新 Turn 无法完整装入预算，缓存会保留预算内的连续尾部。如果连最后一条记录也放不下，缓存会保留符合条件的阅读位置，历史由 `follow` 加载。聊天视图分别记录历史展示范围的起点和阅读位置。回到底部跟随最新消息时，历史展示范围的起点保持不变。如果 Host 返回的初始窗口较小，客户端可以复用同一段历史中连续且经过验证的前缀。遇到缺口或记录冲突时需要重新读取。

Client 的首次 `follow`、重连首屏与 `loadOlder()` 至少请求 50 条以 append 方式追加的 `user/message` 和 `assistant/message` 事件，并向前跨过至少两个 `turn/start`，其中包含已加载窗口开头尚未补齐的轮次。Host 在首次同时满足两个下限的轮次开头停止；若先达到 500 条计数消息或历史已耗尽，则立即返回。Steering 不增加轮次分界。区间内的其他事件随页返回，但不计入消息预算。分页和 follow 请求可选的 `turnWindow` 在 `maxMessages` 上限内指定这两个下限。`loadThrough()` 复用相同规则，仅将每页消息数下限设为 200；500 条上限不限制整次跳转。不带 `turnWindow` 的请求保留按消息对齐的分页方式。

调用方确认 `ctx.sessionController.supportsHistoryWindowStart` 或通过载体收到等效能力通告后，可以给 `follow` 传入 `historyWindowStart`。Host 通过同一份 observation 读取普通开场和扩展窗口，起点为请求指定的非负安全整数序号。只有完整候选窗口含至多 1,500 条记录，且 `records` 数组的 JSON UTF-8 编码至多为 2 MiB，Host 才扩展窗口。起点较晚或候选窗口超限时，Host 返回普通开场。通过已鉴权 relay 发起权威读取时，`follow` 和 `page` 可以携带 `verifiedHistoryWindow` 和 `historyRouteEpoch`。relay 检查该 epoch，并在转发前移除它。

本地 Web 客户端或经验证的 v4 中继重新打开连续的历史窗口时，可以随 `historyWindowStart` 和 `knownHistoryVersion` 发送 `knownHistoryEndSeq`，表示缓存末条事件的下一个序号。如果授权仍有效，同一版本的缓存范围仍覆盖常规首屏，Host 可以回传该序号，只发送缓存末条记录和新增事件。该范围最多含 256 条记录，连同范围元数据最多占 256 KiB。客户端核对版本、会话头、序号和重叠记录后才复用缓存。旧 Host 可以返回完整快照。确认信息无效时，客户端撤回增量请求参数并重试一次。运行中的会话只有在缓存保留全部已显示内容时，才能在确认前展示底部。

Desktop 私有区间读取和 v4 中继分页可以从字节偏移 0 开始请求 `historyChunk`。小页直接返回记录。数据量较大时，Host 将记录数组的 UTF-8 JSON 按字节分片，逐片编码为 base64，单独传递会话头。每次响应连同控制字段最多 256 KiB。Desktop 主进程核实分片偏移连续、会话和历史版本一致、总长度和 SHA-256 匹配、事件序号完整后，才会发布整页。读取取消、授权撤销、数据不完整或单页超过 32 MiB 重组预算时，缓存读取失败。未启用分片的调用方沿用原有单次响应限制。

通过认证的本地浏览器和满足授权条件的 Peer 可以在普通分页请求中指定 `browserHistoryVersion`，保留原有消息和 Turn 数量限制。对于仍在运行的 Session，客户端可通过 `knownHistoryVersion` 请求 Host 确认回退前后共有的历史前缀。Host 在内存中最多保留 32 个旧版本号。确认成功时，`previousHistoryVersion` 指明客户端提供的旧版本，`unchangedBeforeSeq` 表示历次回退中最早受影响的事件序号，该事件本身不在可复用范围内。客户端仍需核实当前访问权限。缺少版本证明、Host 事件通知不连续或 Session 实例已更换时，客户端不能跨版本复用历史。

本地 Web 和满足授权条件的 Peer 可以利用 `follow` 首屏的历史版本，单独读取最多 256 个事件。`session/page` 通过 `beforeSeq` 指定区间终点（不包含该事件），通过 `throughSeq` 指定首屏游标。已验证的请求同时指定这两个游标时，`maxEvents` 将读取量限制在 1 至 256 个事件内，工具调用和结果都计入上限。请求保留 `maxMessages` 以兼容旧版 Host。客户端先核对历史版本、游标和事件连续性，再裁去旧版 Host 按消息分页多返回的记录。独立区间与普通历史共用缓存预算。授权仍有效时，`peekHistory` 可在缓存预览期间直接返回已覆盖的区间。缺少版本号或区间不完整时，调用方可以回退到普通分页。独立读取不会改变 `historyWindowStart` 或 `loadOlder` 游标。

本机 Desktop Host 可以为仍附着在该进程的顶层 Session 签发历史版本，调用方须在精确的 `follow` 首屏或 `events` 分页请求中显式启用。Desktop Main 通过私有 Host 通道核验版本，仅采用 Host 在限量区间响应中返回的原始记录。窗口会跳过自己发出私有证明之前已进入共享池的偏移，并在每次确认后重新计算下一个缺口。两个窗口若在任一响应返回前请求同一批仍缺失的偏移，可能各自取一次；池中只保留一份，之后的窗口跳过该区间。单次请求最多使用 4 次私有见证，并在首次不可用时停止；未补取的偏移仍按普通旧页缺失处理。已持有某次首屏字节的本机 Desktop 调用方，可以在 `follow` 上把这些字节作为 `desktopHistoryOpening` 回传；只有当本次请求重新算出同一个版本、且区间与本次普通首屏完全一致时 Host 才确认——比较的是该版本当前普通首屏的首条记录 seq，以及恰好等于 cursor 的末条记录 seq。被确认的首屏在空 `records` 旁返回同一个 `desktopHistoryOpening`，其余计算字段一律照常；无法识别、已过期或对不上的声明直接忽略，响应就是普通首屏。提交 rewind marker 或卸载 Session 会撤销版本，早于当前 rewind marker 的读取继续走普通历史路径。

旧版 `session/updateQueue` 支持原位编辑待发文本、删除和插话。`inbox` 投影提供 `queueRevision` 时，客户端可使用 `session/updateQueueAdvanced`。Relay 也必须在当前路由通告 `queueActionsVersion: 1`，并在转发前校验 `queueRouteEpoch`。高级操作适用于使用标准 Agent Inbox 的普通 Session。

`move` 校验队列 revision，并将消息移到指定锚点前或后。`beginEdit` 校验 revision，在原队位暂停图文消息，并按顺序返回原始内容。编辑窗口使用同一随机 `editId` 重试。`cancelEdit` 恢复原消息。`commitEdit` 把修改后的消息排到当前队尾，遵循普通 follow-up 的唤醒规则。保留原图时，用 `queue-image` 指定图片在 `editContent` 中从零开始的下标。新增图片沿用普通提示词的接收校验。持有写权限的客户端可用 `restoreEdit` 按当前看到的 revision 显式恢复原消息，无需原编辑 ID。暂停项不会被 claim，旧版操作也不能修改它。

高级操作等待 Session 存储确认后才返回成功。`session/queue-persistence-uncertain` 表示变更已进入运行中的 Session，但存储确认失败。移动结果不明时查看当前队列 revision。开始编辑、提交或取消结果不明时，用同一编辑 ID 重试。提交已经成功时，Host 在检查内容前返回原回执，因此可用空内容查询结果，仍暂停的消息不会因这个查询发生变更。

`session.attachment` 接收 `{ sessionId, attachment: ImageAttachmentRef }`，并把完整引用交给 `AttachmentStore.readImage()`，不读取或遍历 Session 历史。Client 通过 `session.readAttachment(ref)` 传入消息中的引用。连接身份认证和 Gateway 权限检查仍然适用；`sessionId` 为该接口的权限检查指定 Session 资源。授权通过后，处理函数不检查该 Session 是否存在，也不会仅因其不存在而返回 `session/not-found`。获准调用的身份可以读取同一存储中的任意图片，包括仅被其他 Session 引用或未被任何 Session 引用的图片。响应在把 ID、媒体类型、字节数、宽度和高度与存储字节校验后，保留传入的引用。可选的 `name` 和 `originalDimensions` 作为调用方提交的显示信息原样返回，不根据文件校验。对象缺失或无效时返回明确的附件失败。Client 的历史图片缓存按 Session 和附件 ID 保留一份结果与浏览器 URL。

本控制器通过 `ctx.plugin` 组合 `ArchivedSessionGate`：在 Agent 注册表、Session store 与 Workspace 注册表就绪后加载，随控制器一起释放。它的 `agent/pre-step` 监听器会拒绝为已归档会话或其子代理子孙——沿可用的 Session header 读取，从不包括 fork——提出的步骤，因此迟到的唤醒投递会让该回合以 `blocked` 收口而不发出模型请求；取消归档即为整条血缘解除门禁。Subagent runtime 另行检查保留的创建祖先，覆盖中间创建者已离线的托管后代。已归档会话仍在跑的工作由各自的 owner 通过 Workspace 注册表的归档准入（[接缝](../../workspace/workspace/README.zh.md)）报告与停止：运行中的回合由 [Agent 注册表](../../core/agent/README.zh.md)负责，所属任务由[任务注册表接缝](../../jobs/jobs/README.zh.md)负责，子代理子孙由 [Subagent](../../subagent/subagent/README.zh.md) runtime 负责，提醒由 [Schedule](../../schedule/schedule/README.zh.md) 插件负责；本控制器自己不报告任何内容。

<a id="client-references"></a>
## Client 引用

`ctx.sessionHistoryCache.usage` 报告缓存预算和已授权的空间分配，不包含历史记录。`setBudget` 将有效的额度限制应用于非活跃条目。`scope` 为 `desktop-app` 时，同一 Desktop profile 下的窗口共享缓存。

`sessions.retain(target, { source, signal? })` 立即获取一个精确 Client generation 的引用，并启动其共享的首次历史打开。目标是已知 Session id 或持久的直接父子 subagent 地址；Host 在打开历史时校验显式地址。返回引用支持幂等的 `release()` 和 `Symbol.dispose`；其 `ready` Promise 跟随共享的 `Session.open()` 结果，并在该次尝试结算时解析为确切 binding，包括 Remote failure 以 `openState: 'error'` 表示的情况。仅当 `Session.open()` 拒绝、等待方取消或引用提前释放时，`ready` 才拒绝。取消一个等待方不会取消其他 owner 的打开。`sessions.using(target, options, operation)` 等待该次结算，持有引用直到回调结束，并传播被拒绝的就绪与回调失败。

引用保活本地会话数据、作用域 Context 和历史流，不保活 Host Agent。普通 Session 不因保留引用而添加目录行。已保留且具有明确直接父子地址的 subagent 即使尚未收到父目录，也会保留兜底行并通知列表读取方；这些行不加入 Host 列表成员集合。Fork 标题设置直接发送 rename 并应用返回的标题投影，不 retain 子会话，也不打开其历史。最后一个引用释放时，generation 先退出可访问映射，再执行清理；后续获取可以为同一 id 创建新 generation。`binding(id)` 和 `scope(id)` 只借用已有 generation。`retainInfo(id)` 独立于目录成员关系观察稳定的只读来源计数，不执行历史 I/O。消费方来源键可通过声明合并扩展；导航和完成确认属于 UI 消费方，不属于本控制器。所有权与清理规则见 [Client 会话引用](../../../.agents/notes/implemented/architecture/2026-09-15-client-session-references.zh.md)。 模式未知的子代理地址允许读取历史，但仍校验直接父级的一致性；访问权单独按子 Session 检查。成功恢复 descriptor 后确定展示模式；失败只影响该子会话。控制请求仅携带目标 id，由 Host 检查是否支持继续执行。Client 快照仅保留子代理地址；是否能接收续接输入由运行时校验。

<a id="session-media-references"></a>
## 会话媒体引用

当 `connection`、`fs` 与 `attachments` 均被组合时，`SessionMediaReferences` 在鉴权 `connection.fetch` 通道上挂载 `GET|HEAD /api/file?path=<绝对路径>`。它通过 `ctx.fs` 读取普通文件，包括已注册工作区之外的临时路径与远程提供方中的文件。目录包含关系与 MIME 类别均不限制访问；`mime-types` 提供响应类型，未知扩展名使用 `application/octet-stream`。GET 复用 `readBytes` 执行读取前及读取中的字节限制；HEAD 只读取元数据。所有文件均使用 `ctx.attachments.imageLimits.maxImageBytes`（通常为 50 MiB）；超过此上限返回 413。`v` 参数与文件当前 `ctx.fs` 版本不同（包括没有该参数）的请求，会收到 `private, no-store` 的 302，跳转到只含 `path` 与当前 `v` 的同一路由；版本化响应为 `private, max-age=31536000, immutable`，因此浏览器在文件变化前复用缓存内容，私有文件内容可能进入浏览器磁盘缓存。响应包含完整文件，忽略 Range，并携带 `nosniff` 与沙箱 CSP，使直接打开的 HTML/SVG 无法以 API 源身份执行脚本。客户端重写位于 `ui-chat`（`AssistantMarkdown`）；音视频文件响应已可用，Markdown 音视频播放器节点仍是独立工作。

GUI 模型选择要求确切提供方／模型对出现在可用目录中；不可用的选择以 `session/model-unavailable` 拒绝。提示词准入保留已保存的路由，不按目录可用性阻断发送，由请求执行报告凭据缺失或模型不可用。`initializeDefaultModel()` 在账号登录后、其他提供方均未配置 API key 时，将第一个可用账号模型保存为默认模型；凭据检查使用已配置的引用，不依赖模型是否可用。提供方没有可用模型时，初始化以 `session/provider-models-unavailable` 拒绝。可用性变化不会替换模型或改写会话选择。

`session.selectSessionModel` 为单个会话记录模型选择。变更从下一个步骤生效，已准备的步骤继续使用已选模型。旧版 `session.selectModel` 还会在后台保存 profile 的默认模型。后台写入按提交顺序执行，保存失败时记录警告并保留会话选择。

`session.create` 会在创建前校验显式传入的 `initialModelSelection`，并在发布新会话前记录该选择。Host 插件可以用 `validateInitialModelSelection` 提前校验，并调用 `createWithInitialModel` 按指定 ID 创建。该方法会拒绝复用不满足条件或已记录不同模型的会话。即使所选模型与 profile 默认值相同，首条请求也会使用已记录的选择。省略推理强度时，由适配器选择默认值。

连接本地 Host 时，在[模型设置](../../client/ui-settings-models/README.zh.md#default-model-for-new-sessions)中可设置 profile 的默认模型。客户端可通过 `settings.replace` 替换该条目的提供方、模型和可选的推理强度。尚未记录选择或请求的会话使用 profile 的默认模型。

-----

<a id="configuration"></a>
## 配置

| 字段 | 默认值 | 含义 |
|---|---:|---|
| `nativeOpen` | 平台探测 | 是否能把 Session 工作区路径交给原生桌面打开器 |
| `listWorkSliceMs` | `16` | 列表工作时间片，单位为正整数毫秒，在完整条目之间检查 |
| `historyOpeningWaitMs` | `100` | 已验证的 Web 或 Peer 请求激活会话且有更早历史时，Host 等待激活和重新读取实时快照的总时限，取 0 至 100 的整数毫秒。设为 0 或超时时，Host 返回已准备好的快照，仍可按普通方式翻页。 |
| `historyCacheSessionMiB` | `20` | 每个 Session 地址的缓存估算权重，单位为 MiB |
| `historyCachePageMiB` | `200` | Desktop App 或单个 Web 页面的缓存总估算权重，单位为 MiB |

在 Web 打开 **插件 → 会话历史缓存**，可用正整数 MiB 设置两个额度。每 MiB 相当于 Client 估算保留的 1,048,576 字节。当前页面所属 Host 提供额度，本地和已配对远端 Session 共用。已打开页面在收到保存结果后应用设置。缩小额度会立即裁剪或淘汰非活跃条目。正在查看的历史继续显示，之后释放时使用新额度。

Client 缓存发布页面预算和各个已保留地址计入预算的估算权重。重新打开 Session 后，缓存副本和保存的阅读位置仍计入预算。Session 的 `follow` 权限撤销时，保留的条目会被淘汰。用量快照只包含预算、估算权重和已授权的地址与标题元数据。

每个 Desktop 窗口的渲染进程（L1）可以保留最近离开的一个主会话。在授权连续有效时，窗口可在 Desktop Main 和所属 Host 响应前恢复已确认的历史尾部。历史窗口完整且组装完成时，还能复用已组装的会话内容，为此会额外预留一份历史事件的估算体积。输入、实时订阅和阅读位置由各窗口独立管理。撤权、路由中断或历史回退时，窗口撤下缓存预览。

Desktop Main（L2）在多个窗口间共享已验证的历史分页。用量包含各个渲染进程的预留空间与共享分页，两者共同受单 Session 和总预算约束。新窗口可先预览连续的缓存尾部，同时由所属 Host（L3）确认当前版本并返回更新。旧版连接沿用普通开场流程。512 条记录和 512 KiB 的检查仅用于可选的精确开场确认。逻辑读取可以跨越任意多个 256 条记录的分页。Main 按顺序分批发送大响应，每次 IPC 遵守 2 MiB 预算，票据失效时取消传输。退出应用或替换 Desktop Host 时清空共享缓存。

生成的[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-api-session-controller)是所有受支持字段及其 JSDoc 的完整来源。

-----

提示词文本块可用 `quoteRanges` 标记[用户主动引用的片段](../../session/message-quotes/README.zh.md)。本地回显与持久消息都保留这些区间。编辑队列消息时，正文和区间一起更新，原请求标识保持不变。

空的 `prompt.content` 数组仅在普通 Session 空闲、最新失败符合继续条件且使用 queue 模式时请求新轮次。待消费的用户输入阻止准入，非唤醒的注入上下文保留。`conversationContinuation` 提供共用的六码手动策略，独立于提供方重试配置。输入遵循普通 inbox 和 Loop 准入，记录带 `source.kind: 'retry'` 的空 `user/message`；输入身份与调用方元数据用于去重和恢复。仅含空白的文本块仍无效。

<a id="model-experience"></a>
## 模型体验

无；任何模型可见效果都由被调用的 Agent 命令负责。

#### KV Cache 影响

无直接影响；模型请求仍由 Agent 和 LLM（大语言模型）包拥有。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- 单个摘要、查询提供方自身的枚举、最终排序和响应序列化都可能超出列表时间片目标；它不是 Host 延迟的硬上限。
- 图片字节上限不校验解码后的尺寸或像素数。
- follow 恢复失败会对调用方可见，而不会无限重试。
- 浏览器原始字节上传使用一次不带断点续传偏移的流式 HTTP 请求；重试会从第零字节重新传输整个文件。
- Fork 标题递增会在 Host 规范化候选标题之前，先将其与客户端列表比较：同一来源的并发 Fork，或被 Host 按字节上限截断的标题，仍可能产生重复标题。
- 文件引用补全使用共享 Agent lookup，因此可能恢复冷 Session；`skills/list` 目录是不激活 Agent 的 skill 元数据读取路径。
- 受理/运行的展示记忆只存在于客户端内存，页面重载后即丢失。
- 该记忆不在 tab 之间共享：同一会话可能在一个 tab 中已转正，在另一个 tab 中仍显示为 `New Session`。


<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文——点击展开</summary>

无。

</details>
