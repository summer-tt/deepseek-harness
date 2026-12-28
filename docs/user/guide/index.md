# Use the Web UI

English | [中文](index.zh.md)

Start the Web UI through the [root README](../../../README.md#run); the command prints its URL. This guide begins after that server is running. The `dsh` process uses its invoking directory as the default filesystem location, but a fresh Web UI has no selected workspace until you add one.

## Configure a model

Open **Settings → Models**, enter a [DeepSeek API key](https://platform.deepseek.com/), and save it. The model route becomes usable immediately without restarting the server.

The [model configuration guide](./providers.md) covers other providers and custom OpenAI-compatible endpoints.

## Choose a workspace

Click **Choose workspace**, add the project directory where you started `dsh`, and select it. The session composer remains unavailable until a workspace is selected.

## Run a task

Start a session and send:

> Summarize this repository and identify its main packages.

The agent can read and edit workspace files, run commands, delegate work, and maintain a plan. The Web UI asks before operations that require approval under the active permission policy.

## Read the transcript while drafting

Press `Esc` in the composer to focus that conversation’s transcript. If a suggestion menu is open, the first `Esc` closes it. Press `j` or `Ctrl+E` to scroll down 48 pixels, or `k` or `Ctrl+Y` to scroll up by the same amount. Hold the keys to keep scrolling. Press `g` twice within two seconds to jump to the beginning, or `Shift+G` to jump to the bottom and follow new replies.

Press `l` to move from the main transcript to the active conversation in the right sidebar, or `h` to return. Press `i` to edit the draft in the focused conversation.

To stop the running agent in the focused conversation, press `Cmd+Alt+X` on macOS or `Ctrl+Alt+X` on Windows and Linux in the Web UI. The Desktop shortcut is `Ctrl+Shift+D`. You can change or clear the shortcut in Settings.

## Continue

- [Configure models](./providers.md)
- [Import DeepSeek chats](./deepseek-chat-import.md)
- [Use computer use](./computer-use.md)
- [Send messages between Sessions](../session-control.md)
- [Use the Python SDK](./python-sdk.md)
- [Publish the Web UI behind a reverse proxy](./public-deployments.md)
- [Uninstall DSH Desktop](./desktop-uninstall-cleanup.md)
- [Use other CLI modes](../../../apps/cli/README.md)
- [Develop a plugin](../develop/basic/index.md)
