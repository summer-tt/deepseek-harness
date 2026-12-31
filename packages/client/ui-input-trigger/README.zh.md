---
description: "Web GUI 的输入触发流水线：光标处的 / 与 @ 检测、分组候选菜单，以及把 pick 路由到已注册 source；供斜杠命令与引用的用户与维护者阅读。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-input-trigger

[English](README.md) | 中文

## 概述

当用户在 Web GUI 的光标处键入 `/` 或 `@` 时，本包会为斜杠命令、文件引用和会话引用打开分组菜单。它支持键盘和指针选择，包括下钻候选项，以及只打开单个候选分组的 launcher。可选的逐触发符查询策略可以增加多词查询、分类控件与菜单文案；流水线保留触发校验、原生 `@@` 语法与请求取消。pick 会触发命令流程或插入引用，具体结果由消费方输入表面处理。本包只影响浏览器呈现；它既不组装也不发送模型请求。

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

没有查询策略时，`@` 按原生引用语法解析：单个 token 在水平空白处结束，`@@` 是会话快照形式，带引号的路径、目录分隔符或新的触发符会结束 token。`@@` 在结果为空时保持菜单打开。按 Esc 会保留草稿。选择结果会替换从触发符到光标的全部查询文字。

可选查询策略注册到某个触发符后可以扩展该触发符的 token：只有策略能认领跨越水平空白的单个 `@` token（原生语法不接受这种输入），决定搜索范围、多词与空菜单行为，并提供分类按钮标签、提示、空结果文案与标题匹配词。扩展 token 不会跨越引号、换行、占位符、路径分隔符或新的触发符，只有字面 `@@` 能设置 `doubleAt`。

只有 `@@` 会把 `CandidateRequest.doubleAt` 设为 `true`，请求附带会话上下文；策略无法设置该字段。`referenceScope` 只控制候选搜索范围。标记为 `disabled` 的候选仍然可见，鼠标和键盘均无法选中。

与 `ui-conversation` 一起挂载本插件；用户在光标处键入触发器时，菜单随即出现在输入浮层中。分组候选项渲染在标题行之下，或渲染在 source 附加在自己各行上的小节标题之下；pick 路由到 source，消费方表面应用其结果——斜杠命令打开其弹窗或执行，引用插入其行内 token。菜单图标和导航箭头使用 `--dsw-alias-menu-icon` 文本色。每一行显示图标、标题（候选项的 `label`，没有 label 时显示 `name`）、当标题不是 `name` 的另一种大小写写法时跟在标题后的 `name` 别名，以及右对齐的说明；查询同时匹配 name 与 label。策略提供 `controls` 时，其 `options` 会渲染在原有分类行中，使用给定的 `ariaLabel`、标签与 `disabled` 状态，可选的 `hint` 与 `emptyText` 使用原有位置，`terms` 用于高亮会话标题中的匹配词；没有 `controls` 时，字面 `@@` token 只显示快照提示及其已稳定为空时的空结果文案。

<a id="query-policies"></a>
### 查询策略

`ctx.inputTriggers.registerQueryPolicy(trigger, policy)` 在当前服务实例中为某个触发符安装一个可选的 `QueryPolicy`，并返回幂等的 disposer。同一触发符已有注册时，在新的注册释放前再次注册会抛出错误；注册或释放只会关闭该触发符打开的菜单并中止其在途候选请求，其他 source 保持注册。请通过 `ctx.effect` 注册，以便插件卸载时自动释放。

`QueryPolicy.resolve(request)` 接收 `{ query, doubleAt, previousScope?, previousExplicit?, selectedScope? }`：`query` 是触发符与光标之间的原始未裁剪文本，`doubleAt` 仅对字面 `@@` 为 true，当同一输入框和触发起点继续时 `previousScope` 与 `previousExplicit` 携带上一次命中的状态，`selectedScope` 只在用户点击分类按钮时出现。返回 `undefined` 会回退到原生语法；返回 `QueryPolicyDecision` 则提供 `referenceScope`、`explicitSession`、`multiWord`、`consumeEmpty`、`keepEmpty` 与 `controls`（`QueryPolicyControls`：`ariaLabel`、`options`、可选 `hint` 与 `emptyText`，以及 `terms`）。策略抛出异常时会被捕获，该 token 回退到原生语法。

策略状态按服务实例、控制器、输入框、触发起点与搜索范围隔离；切换范围会中止旧请求、忽略晚到的结果并重新匹配，`keepEmpty` 让所有分组稳定为空时菜单保持打开，`consumeEmpty` 在没有高亮候选时消费 Enter。没有策略时，原生单 `@` token 不携带 `referenceScope` 或多词字段；字面 `@@` 保持会话快照范围与显式空结果保护。请求、决策与控件类型均从 `./client` 入口导出。本包不附带任何策略，没有策略时所有触发符保持原生语法。

### 键盘与鼠标

菜单打开期间 composer 表面保持焦点：行在 mousedown 时完成 pick，高亮由 `aria-activedescendant` 承载，指针落在菜单与所在 composer 卡片之外即关闭菜单。默认高亮是菜单顺序中的第一项，并等到其前面的各组都返回后才确定，因此较快返回的数据源不会优先获得高亮。如果数据源发布中间结果，重新排序后高亮仍跟随同一个候选项的 `id`。该候选项消失后，菜单等待用户重新选择。从 launcher 按钮打开菜单时会先把键盘还给编辑器再开菜单，因此方向键在那里同样可用。空格与回车裁决按注册序轮询可选的 `matchSpace`／`matchEnter` 钩子；第一个非 undefined 的应答胜出，source 也可以拒绝它无法整体消费的提交。恢复持久化的命令 chip 时，`resolveClaim` 轮询可选的 `matchClaim` 钩子：它等待 source 自身预热完成，只应答 claim，从不打开弹窗、运行动作或执行命令。Tab 会作用于高亮补全项：声明 `drill: true` 的候选项以 `action: 'drill'` 进入 `onPick`，普通候选项则以 `action: 'pick'` 完成选定；没有高亮项时 Tab 原样放行，原生焦点遍历不受影响。Escape 与 Shift+Tab 则是离开菜单——它们从不选定，因此退出动作不会消耗或改写草稿。被关闭的菜单保持关闭：同一个 token 以同一查询重新 track 时菜单不会重开——因此指针关闭之后恢复光标、或已选定的命令关闭它自己打开的界面，都不会把菜单召回来；输入新的查询或移到另一个 token 才会重新武装。可下钻行尾的 chevron 向指针用户提供同一个动词。实现可选 `header` 钩子的 source 还会在其分组上方发布面包屑：流水线在每次命中时用实时查询、以及该查询由下钻还是由键入产生这一事实重新询问它，点击面包屑经 `onPick` 以 `action: 'drill'` 回到该 source。

来源可以实现 `openReference(session, reference)`，打开草稿引用而不提交。来源可以先接受预览请求，再异步加载目录。标签按来源名称路由；可编辑文本按来源当前的词表路由。返回 `false`、来源缺失或控制器已释放时，保留编辑器原有的手势处理。

-----

<a id="understand-the-implementation"></a>
## 理解实现

菜单采用共享 `MenuSurface` 材质，包括用于背景模糊的 macOS 底层；自定义内容遵循[菜单规则](../../../docs/web-styling.zh.md#component-rules)。

<details>
<summary>实现细节——点击展开</summary>

`src/core/` 是纯内核——触发器检测、菜单归约与精确匹配，零 React／DOM／cordis——而 `src/client/service.ts` 把内核接到菜单快照存储、逐 hit 候选拉取（以 generation 把关、被后继请求通过 `AbortSignal` 取代、失败的 source 静默丢弃并留一条 console 记录）与 pick 路径上。服务在其实例上按触发符保存可选策略，并把查找函数传给每个控制器；track 在打开或细化菜单前解析策略，策略变化只关闭该触发符拥有的菜单。跨水平空白的 `@` 扩展检测只在 `@` 存在策略时运行。每个会话 scope 各解析一个 `InputTriggerController`（`sessionOf`）；对话接线层在控制器上驱动 `track`／`arbitrate`／`onSpace`／`adjudicate`。本地会话在注册时预热数据源。配对会话等待前台视图打开历史后再预热，重连时也遵循这一规则。`lexicon` 名录在预热后变化的 source 实现 `subscribeLexicon`，控制器每收到通知就重拉。`MenuView` 自注册进 `conversation.input.overlay`（列表类，会话 scope），菜单关闭期间渲染 null。`listbox` 角色落在其滚动视口而非有界外壳上，因为面包屑头部不是选项，listbox 也不得承载它；面包屑走菜单存储之外的独立快照存储，冻结的归约器因此对它一无所知。overlay 的 SlotMap 合并放在本包，因为依赖方向（ui-conversation → ui-input-trigger）不允许反向的类型导入。

已挂载视图发起菜单选择或 Enter 判定时会提供其 `composerId`。如果菜单由某个 composer 发起，只有该视图渲染菜单并处理外部点击。同一会话有多个视图时，source 可用这个 ID 在发起操作的视图中打开自己的面板。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

当触发流水线不够用时阅读以下页面。它们从流水线延伸到注册进其中的 source，以及拥有输入的会话外壳。

- [ui-commands](../ui-commands/README.zh.md)——把 `/` 命令 source 注册进本流水线并拥有命令弹窗外壳。
- [ui-reference](../ui-reference/README.zh.md)——注册 `@` 文件与会话引用 source。
- [ui-conversation](../ui-conversation/README.zh.md)——声明输入浮层 slot 并拥有 composer 与输入状态机。
- [Web 客户端架构](../../../docs/subsystems/web-client.zh.md)——浏览器插件行如何加载并注册 slot。

-----

<a id="model-experience"></a>
## 模型体验

无。触发流水线只是浏览器呈现——pick 产出命令声明与引用插入，其模型可见后果由消费方宿主与输入状态机包负责。

#### KV Cache 影响

无；该包既不组装也不发送提供方请求。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>


这些限制界定了当前触发流水线。它们是当前包约束，不是通用菜单对比或任务积压。

- **只有全局 source 层**——会话 scope 的 source 注册（逐会话遮蔽）已有设计但未启用；台账记录着触发条件，即真实的逐会话 source 需求。
- **不附带查询策略**：本包只渲染策略提供的控件与多词、空菜单行为，自身不注册任何策略；没有策略时，单个 `@` token 在水平空白处结束，也不渲染分类按钮。
- **overlay 的 SlotMap 合并归属与 slot 所有权分离**：唯一的 `conversation.input.overlay` 合并放在本包，而 ui-conversation 拥有其锚点、children 声明与生命周期，因为依赖方向是 ui-conversation → ui-input-trigger。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
