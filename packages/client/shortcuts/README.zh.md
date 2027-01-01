---
description: "为每台设备自定义应用键盘命令"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-shortcuts

[English](README.md) | 中文

## 概述

为每台设备自定义应用键盘命令。桌面端和 Web 按接收输入的设备选择不同默认键位。自定义键位在同一设备重新加载后保留。命令随所属插件卸载而移除，保存的覆盖仍保留供重新安装使用。

Windows 在修饰键之间及第一个普通键之前使用 ` + `。Windows 和 macOS Desktop 上同时按下的两个普通键均并排显示，如 `F G`，提示和快捷键速查保持一致。

## 目录

- [使用此包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步阅读](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用此包

Web 应用 bundle 自动挂载此包。功能插件在 `ctx.effect()` 中通过 `ctx.shortcuts` 注册命令。每个命令为 `desktop:macos`、`desktop:windows`、`desktop:linux`、`web:macos`、`web:windows` 和 `web:linux` 显式声明默认值。省略的配置不绑定按键。服务接收物理 `code`，按设备展开 `primary`，并拒绝重复 ID 和普通命令之间重叠的默认键位。同一可观察目录提供名称、键帽、已修改标记和键位冲突。命令所属插件在执行操作前解析当前目标。

要为其他插件的普通可编辑命令提供默认键位，先检查 `ctx.shortcuts.contributeDefaults` 是否存在，再在 `ctx.effect()` 中返回 `ctx.shortcuts.contributeDefaults(id, defaults)` 的结果。命令注册后，这些默认键位才会生效。固定命令和作用域命令忽略这些设置。服务会复制键位，并在应用任何改动前拒绝格式错误的输入。用户改键和显式禁用始终优先。恢复默认值时使用当前生效的默认键位，无需将它写入用户偏好。

自行处理按键序列的普通命令可以用 `fallbackKeys` 提供显示用的键帽。偏好设置就绪且命令没有绑定或用户覆盖时，目录显示这些键帽。命令所属插件通过 `observeFixedInput` 处理序列，必须遵守用户显式禁用的设置。键帽本身不会注册按键或修改已保存的偏好。

未指定的平台沿用命令所属插件的默认值。如果键位未通过命令校验，或与固定按键、其他命令的原始默认键位或其他插件提供的默认键位冲突，仅相应平台回退到原始默认值。同一命令同时收到多份默认设置时，所有这些设置都暂停生效。调用注销函数仅撤销本次注册并重新计算默认值，重复调用没有影响。

如果快捷键只在面板获得焦点时生效，先检查服务是否满足 `scopedVersion === 1` 且提供 `registerScoped()`。调用 `registerScoped()` 注册本地命令时，指定 `dispatch: 'local'`、带命名空间的 `scope`（例如 `example.menu`）和返回本地化名称的 `scopeLabel()`。在面板自身设置 `data-shortcut-scope="example.menu"`，通过 Portal 挂载的面板也一样。每条命令只注册一次，通过 `context.target` 找到获得焦点的面板实例。旧客户端跳过快捷键注册，保留面板控件。未注册命令的自定义绑定保留但不生效。作用域随命令注册，无需修改偏好设置的存储格式。

每个元素最多声明一个作用域。服务从焦点所在的最内层作用域开始，逐层向外查找，最后尝试普通本地命令。只有 `pass` 允许继续查找。面板暂时无法执行操作时，可返回 `blocked` 阻止按键继续传递。作用域命令需要一个普通键和至少一个 Shift 以外的修饰键，也可额外按住 Shift。不同作用域的命令、作用域命令与普通本地命令可以共用同一组合。同一作用域内的命令、原生绑定、固定操作和重叠的双键组合仍按冲突处理。

Web 上的 `dispatch: 'local'` 命令允许在 macOS 绑定 Control+W，在 Windows 和 Linux 绑定 Control+Backspace。仅当本地命令使用精确的 `conversation.hero` 作用域时，才额外允许 macOS 上的 Control+KeyH、Control+KeyD 以及 Windows 和 Linux 上的 Alt+Shift+KeyH、Alt+Shift+KeyD；其他作用域、分发模式、按键、平台或修饰键组合都不会因此放行，所有全局命令仍遵循原有校验规则。

功能插件通过 `registerFixed()` 贡献只读序列，通过 `observeFixedInput()` 观察局部控件处理后的输入。固定操作行随所属注册和语言变化。插件可以将固定操作放在 `application` 展示分组中，操作仍不可编辑。每个操作至少声明一个物理按键组合，不保存覆盖配置。这些组合参与冲突校验，不能分配给可编辑命令。

为保持兼容，Host 保留了 `stopSequenceMs` 这一 volatile 配置项。默认值为 500 毫秒，只接受 1 至 2,147,483,646 的整数。已打开的页面无需重新挂载插件即可读取更新后的值。这项配置不影响停止 Agent 的操作。

偏好只保存覆盖：缺少命令表示继承默认，`null` 表示清除绑定，恢复默认则删除覆盖。全部恢复只影响当前运行端／平台配置。Web 使用同 origin 的 `dsh.keybindings.v1` 存储；Desktop 使用 Electron 设备本地的 `userData/keybindings.json`，与 Harness home 和工作区设置独立。其 schema 版本与 Session 数据无关。 macOS 和 Windows Desktop 读取版本 1 时不重写，在下次成功编辑时保存为版本 2；版本 2 增加可选的 `secondCode`。Web 和 Linux 保留原有绑定限制。

Windows 和 macOS Desktop 接受一至两个不同的受支持非修饰键，可搭配零至四个修饰键。双键绑定要求按住时间重叠，顺序不限。仅含修饰键的绑定会被拒绝。同一修饰键集合下，单键与包含该键的双键组合冲突，包括固定操作占用的按键。已保存的绑定若与当前挂载的固定操作冲突，会保留显示但不能执行。包括 Command+C 和 Ctrl+C 在内的原生绑定优先于原生操作、编辑器、终端、内嵌页面和模态控件。录制和输入法组合状态仍受保护。只有两个键都按住时，原生双键组合才优先接管。第一个键仍正常处理，可能输入一个字符。

在 Desktop 上，焦点位于会话输入框时，按 Ctrl+↑/↓ 跳到上一轮或下一轮，按 Ctrl+Home 回到第一轮提问处，按 Ctrl+End 回到会话底部并跟随新增内容，按 Ctrl+U/D 向上或向下滚动半页。Web 上对应的默认快捷键分别为 Mod+Shift+↑/↓、Mod+Shift+Home、Mod+Shift+End 和 Mod+Alt+U/D。Mod 在 macOS 上是 Command，在其他平台上是 Control。导航时保留草稿和选区，并使用当前绑定。无修饰键或仅带 Shift 的按键仍用于输入和选择文本。

在输入框中按 `Esc`，焦点会移到当前会话的历史区域。此时按 `j` 向下滚动 48 个 CSS 像素，按 `k` 向上滚动相同距离。长按可连续滚动。输入框中的 Ctrl+E 和 Ctrl+Y 留给文本编辑操作。

在主会话的历史区域按 `l`，焦点会移到右侧栏当前侧边对话或子智能体会话的历史区域。在那里按 `h` 返回主会话的历史区域。目标不可用时，焦点保持不变。按 `i` 回到当前聚焦会话的输入框。

打开侧边对话后，在主会话输入框中按 Ctrl+L，焦点会移到当前活动的侧边对话输入框。在侧边对话输入框中按 Ctrl+H，焦点会回到主会话输入框。Web 上对应的默认快捷键是 Mod+Alt+L 和 Mod+Alt+H。两个输入框各自保留草稿和选区。如果目标区域没有可见且可编辑的输入框，焦点保持不变。

焦点回到页面背景时，如果只有一个可见的主会话，可以按快捷键翻半页，或按 `i` 聚焦该会话的输入框。关闭菜单后，如果焦点停在输入框内的按钮上，按 `i` 可以回到该输入框继续编辑。侧边会话也适用。在编辑器中按 `i` 仍会输入文字。

首次读取完成后激活键位。读取失败保留上次接受的配置；没有已接受配置时使用默认值。偏好不可读时，编辑和全部恢复均保持禁用。修复存储文档后重新打开应用；重置操作不会替换不可读或未来版本的数据。写入失败保留有效键位和草稿。其他浏览器标签页的更新使打开的草稿过期，保存前需要核对最新配置。浏览器写入前重新读取，但同时跨标签页写入仍采用最后一次成功写入。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

Host 构建在 Desktop 打包键盘集成之前生成 Node 入口和 `./protocol`；Client 阶段生成浏览器 bundle。

Windows 和 macOS Desktop 在局部处理器之前拦截匹配原生绑定的完整组合，通过可信 preload 转发。所有平台的 Desktop 启动都要求原生键盘桥接。适配器仅拦截初次按下事件已被拦截的按键的松开事件。默认绑定与用户保存的绑定优先级一致。所有平台都通过 DOM 分发 `dispatch: 'local'` 命令，并遵守命令声明的区域。在可编辑区域，窗口捕获阶段的监听器允许符合条件的本地命令在编辑器改动草稿前处理带修饰键的组合。其他 DOM 快捷键在局部处理器之后分发。输入法组合、死键、AltGraph 和已消费的输入继续传递；macOS Web 可在输入法组合之外消费已绑定且报告为死键的 Option+Command+N 或 Option+Command+E，不保护后续输入。Web 和 Linux 的模态层阻止后台命令。只有声明了 `allowRepeat: true` 的命令才会在长按时重复执行。其他命令仍会拦截已接管的重复事件。上下文携带原始 DOM 输入元素，包括 shadow root 内的元素。仅重复触发的 DOM keydown 事件提供 `repeat: true`。owner 同步解析目标，并负责操作错误。`ctx.shortcuts.closeWindow()` 统一持有 Desktop 键盘桥接，并携带当前已接受的 revision；Web 调用和桥接请求错误均返回失败。纯 `./protocol` 导出不依赖 React、DOM 或 Electron，在两个适配器间共享校验和串行持久化。显式覆盖取代冲突的新默认值；互相冲突的显式覆盖全部禁用。Desktop 拒绝过期版本，并将 IPC 限制在当前产品窗口和顶层 frame。适配器调用被拒绝时会记录日志并返回保存失败；发布已接受命令目录时的错误会向调用方抛出。

DOM 固定输入观察者在应用分发前收到输入法组合和消费标记。消费事件后，后续观察者和命令不能使用它。焦点、指针、窗口失焦、输入法组合、模态变化和局部停止传播会重置待完成的 DOM 序列。原生双键状态在窗口失焦、焦点 frame 或配置变化、输入法组合、录制和修饰键释放时重置。Electron 在原生拦截后可能省略 keyup；原生绑定完成时立即清空按住状态，因此每次触发双键组合都需要重新按下两个键。释放修饰键会清空按住状态，因为 macOS 在按住 Command 时可能省略字符键的 keyup。适配器释放时移除监听器和模态观察者；单个功能观察者失败不妨碍其他观察者接收输入。

Desktop 原生菜单和内嵌 frame 使用与 DOM 输入相同的命令注册表。Preload 和 Client 将获焦 iframe 的名称或浏览器 webview 租约与原生输入匹配；Client 拒绝旧配置消息。浏览器 guest 的输入监听在租约释放时结束，无需等待 guest 销毁完成。原生菜单选择是显式操作，不依赖快捷键绑定。双键组合没有原生菜单快捷键，其键位仍显示在快捷键速查中。Windows 和 macOS Desktop 之外的终端 Ctrl+W/R 保留为局部输入。显式原生菜单操作保留模态检查；键盘绑定使用对应设备的分发策略。

</details>

-----

<a id="further-exploration"></a>
## 进一步阅读

- [Web Client](../../../docs/subsystems/web-client.zh.md)
- [UI primitives](../ui-primitives/README.zh.md)
- [Web app bundle](../../bundle/web-app/README.zh.md)

-----

<a id="model-experience"></a>
## 模型体验

无；此包是浏览器侧 UI 插件，不注册面向模型的内容。

#### KV Cache 影响

无；此包不组装或发送模型提供方请求。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- 功能 owner 显式声明 Windows 和 macOS Web 的默认键位：Mod+Slash、Mod+Backslash 和 Control+Backquote 保持双键；其他不含 Alt 的默认键位使用 Mod+Alt，含 Alt 的使用 Mod+Shift，其中全屏使用 Mod+Alt+Enter，会话重命名使用 Mod+Alt+G。Web 设置使用 Mod+Alt+Comma，将 Mod+Comma 留给浏览器。macOS Web 的“刷新当前页”默认不绑定快捷键，以保留浏览器自身的 Command+Option+R 操作；刷新按钮和用户显式绑定仍然可用。Mod 在 macOS 上为 Command，在 Windows 上为 Control。Windows 和 macOS 的 Web、Desktop 均接受任意三个或四个不同修饰键的组合。Web 在所有平台上都接受 Ctrl+Alt+← 和 Ctrl+Alt+→，也接受上述组合及 Mod+Shift 组合。浏览器或系统能否送达按键需在对应平台测试。Linux Web 接受 Mod+Slash、Mod+Shift+Comma 和 Mod+Shift+Period。未送达窗口的操作系统快捷键无法被拦截。Windows 和 Linux 浏览器可能在页面收到 Control+W 前就关闭当前标签页。macOS 浏览器保留 Command+W。双键组合等待第二个键时，不延迟或消费第一个键；原生操作或焦点变化可能使组合无法完成。命令注册或注销会使打开的编辑草稿过期，即使保存的偏好未改变。Desktop 在每次命令目录更新时重新读取文件，不设置文件 watcher。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文——点击展开</summary>

无。

</details>
