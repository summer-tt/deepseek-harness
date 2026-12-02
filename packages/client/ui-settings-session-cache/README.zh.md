---
description: "设置 Web 或桌面应用会话历史缓存的单会话上限和总上限。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-settings-session-cache

[English](README.md) | 中文

## 概述

在**插件**中打开**会话历史缓存**，设置为非活跃会话保留多少历史。在 Web 端，本机和远端会话共享各浏览器页面的总上限，保存后，有权读取设置的已打开页面也会更新。在桌面端，同一应用中使用同一配置档案的所有窗口共享会话的已确认历史缓存。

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

**单会话上限（MiB）**限制单个会话能占用的缓存容量。在 Web 端，**页面总上限（MiB）**限制单个页面的历史和阅读位置合计占用的容量。在桌面端，单会话上限和**共享总上限（MiB）**都适用于共享历史缓存，各窗口独立保留阅读位置。两个字段都接受正整数。清空字段并保存即可恢复部署默认值。保存失败时，表单会保留修改供你检查。

在 Web 端，**当前窗口缓存用量**包含已保留的历史和阅读位置。在桌面端，**共享缓存用量**按共享历史估算占用。两处都显示剩余额度和总额度。图表按估算占用从大到小排列会话，并用不同颜色标记本机和远端 Host。悬停、聚焦或点按色段可查看会话名和估算占用。可以用 Tab 或方向键访问较小的色段。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节</summary>

客户端插件监听共享的 `session-controller` 设置，并将已接受的完整预算交给 Session Controller。桌面端会附上同一份已接受设置文档的 revision，供共享缓存判断各窗口所发预算的先后顺序。编辑器需要设置读取权限，操作控件还要求文档可写且用户拥有修改权限。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [Session Controller](../../api/session-controller/README.zh.md)说明缓存行为。
- [插件页](../ui-plugin-manager/README.zh.md)说明内置配置卡片。
- [共享设置](../ui-settings/README.zh.md)说明浏览器读取的已接受设置及写入队列。

-----

<a id="model-experience"></a>
## 模型体验

无，本包只设置客户端的非活跃会话历史缓存上限。

#### KV 缓存影响

无。上限只适用于客户端的会话历史缓存。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **设置读取权限**。浏览器在首次读到有效配置前使用 Session Controller 的初始上限。设置之后无法读取时，页面保留最后一次生效的预算。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文</summary>

无。

</details>
