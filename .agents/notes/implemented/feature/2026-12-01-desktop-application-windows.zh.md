# Agent Note: Desktop 的完整应用窗口

Status: implemented

[English](2026-12-01-desktop-application-windows.md) | 中文

## 问题

用户需要并排使用不同的会话和工作区，并在每个窗口内使用工作区、插件、设置和原生功能。

## 决策

同一个 Desktop 进程负责 profile 和 Host。每个工作区窗口加载相同的应用文档和 preload。主进程将原生操作路由至已登记的应用窗口，并在相应入口校验发起请求的主 frame。新建窗口使用 `sessionStorage` 保存各自的浏览和编辑状态。首个窗口沿用原有持久存储，升级后仍能恢复已保存的状态。

## 考虑过的替代方案

**每个窗口启动一个 Desktop 进程**会争用同一 profile 和 Host 资源。**只显示会话的窗口**缺少独立工作所需的导航和原生工具。**让所有窗口改用 `sessionStorage`**会导致首个窗口在应用重启后无法恢复原有状态。

## 影响

新建窗口刷新后会恢复自己的视图。仍有其他窗口时，关闭一个新建窗口可能丢弃其视图和未发送草稿。已保存的会话和运行中的任务由共享 Host 管理。关闭最后一个工作区窗口会隐藏现有文档，Host 继续运行。参见[桌面窗口命令](../../../../apps/desktop/README.zh.md#closing-the-window-and-quitting)。
