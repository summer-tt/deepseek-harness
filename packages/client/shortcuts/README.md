---
description: "Customize application keyboard commands for each device"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-shortcuts

English | [中文](README.zh.md)

## Summary

Customize application keyboard commands for each device. Desktop and Web choose separate defaults for the receiving device. Custom bindings survive reloads on the same device. Commands disappear when their owning plugin unloads, while their saved overrides remain available for reinstallation.

Windows uses ` + ` between modifiers and the first ordinary key. Two simultaneous ordinary keys appear side by side, such as `F G`, on Windows and macOS Desktop, including tooltips and the shortcut reference.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

The Web app bundle mounts this package automatically. Feature plugins register commands through `ctx.shortcuts` inside `ctx.effect()`. Each command declares defaults for explicit `desktop:macos`, `desktop:windows`, `desktop:linux`, `web:macos`, `web:windows`, and `web:linux` profiles. An omitted profile is unbound. The service accepts physical `code` values, expands `primary` to the device modifier, and rejects duplicate ids and overlapping defaults between ordinary commands. Labels, keycaps, modified flags, and binding conflicts share one observable catalog. Command owners resolve the current target before executing an action.

To supply defaults for another plugin’s ordinary editable command, check that `ctx.shortcuts.contributeDefaults` exists and return `ctx.shortcuts.contributeDefaults(id, defaults)` from `ctx.effect()`. The contribution waits for the command to register. Fixed and scoped commands ignore it. The service copies the bindings and rejects malformed input before applying any changes. User bindings and explicit unbindings take precedence. Restoring defaults uses the active contribution without saving it to preferences.

An ordinary command that handles its own key sequence can supply `fallbackKeys` for display. The catalog shows these keycaps when preferences are ready and the command has neither a binding nor a user override. The owner handles the sequence through `observeFixedInput` and must honor explicit unbindings. The keycaps do not register a gesture or change stored preferences.

Each omitted profile keeps the owner’s default. A binding that fails the command’s validation or conflicts with a fixed key, another command’s original default or a competing contribution falls back to the owner’s default for that profile. Multiple contributions for one command suspend all contributions for that command. Disposing a contribution removes only that registration and recomputes the defaults. Calling its disposer again has no effect.

For a shortcut confined to a focused panel, check `scopedVersion === 1` and the presence of `registerScoped()` on the service. Pass a local command with `dispatch: 'local'`, a namespaced `scope` such as `example.menu`, and a localized `scopeLabel()` to `registerScoped()`. Put `data-shortcut-scope="example.menu"` on the panel itself, including panels mounted through portals. Register once per command and use `context.target` to identify the focused instance. On older clients, omit the shortcut and keep the panel controls available. Saved bindings for absent commands stay dormant. Scope metadata belongs to the live command and does not change the preferences format.

Each element owns at most one scope. Matching local commands run from the innermost focused scope out to the ordinary local command. Only `pass` continues the search. Return `blocked` to consume a shortcut when the panel cannot act. Scoped commands require one ordinary key and a modifier other than Shift, optionally with Shift. They can share a binding with another scope or an ordinary local command. Commands in the same scope, native bindings, fixed actions and overlapping two-key chords still conflict.

On Web, a command with `dispatch: 'local'` may bind Control+W on macOS or Control+Backspace on Windows and Linux. A local command with the exact `conversation.hero` scope additionally admits Control+KeyH and Control+KeyD on macOS and Alt+Shift+KeyH and Alt+Shift+KeyD on Windows and Linux; no other scope, dispatch mode, key, platform, or modifier set gains those browser combinations, and every global command keeps the existing validation.

Feature plugins contribute read-only sequences through `registerFixed()` and observe locally arbitrated input through `observeFixedInput()`. Fixed rows follow the owning registration and locale. Owners may use the `application` display group without making the action editable. Each action declares at least one physical combination and has no saved overrides. These combinations participate in conflict checks and cannot be assigned to editable commands.

The Host retains the volatile `stopSequenceMs` setting for compatibility. It defaults to 500 milliseconds and accepts integers from 1 to 2,147,483,646. Open pages can read updates without remounting the plugin. The setting has no effect on stopping an agent.

Preferences store only overrides: a missing command inherits its default, `null` clears its binding, and restoring a default removes its override. Restore All affects only the current runtime/platform profile. Web uses origin-local `dsh.keybindings.v1` storage; Desktop uses Electron's device-local `userData/keybindings.json`, independently of Harness home and workspace settings. The schema version is independent of Session data. macOS and Windows Desktop read version 1 without rewriting it and save version 2 on the next successful edit; version 2 adds optional `secondCode`. Web and Linux retain their existing binding restrictions.

Windows and macOS Desktop accept one or two distinct supported non-modifier keys, with zero to four modifiers. Two-key bindings require overlapping presses in either order. Modifier-only bindings are rejected. A single key and a pair containing that key conflict when their modifiers match, including keys reserved by fixed actions. Previously saved bindings that overlap a mounted fixed action remain visible but cannot execute. Native bindings, including Command+C and Ctrl+C, take priority over native actions, editors, terminals, embedded pages, and modal controls. Recording and input-method composition remain protected. A native pair takes priority only once both keys are held. The first key retains its normal behavior and may insert a character.

With the composer focused on Desktop, use Ctrl+↑/↓ to visit the previous or next Turn, Ctrl+Home to visit the first prompt, Ctrl+End to scroll to the bottom and follow new content, and Ctrl+U/D to scroll by half a page. Web uses Mod+Shift+↑/↓, Mod+Shift+Home, Mod+Shift+End and Mod+Alt+U/D respectively. Mod is Command on macOS and Control elsewhere. Navigation preserves the draft and selection and follows your current bindings. Unmodified keys and Shift alone stay available for typing and selection.

Press `Esc` in the composer to focus its transcript. With the transcript focused, `j` scrolls down 48 CSS pixels and `k` scrolls up by the same distance. Hold either key to keep scrolling. These commands leave Ctrl+E and Ctrl+Y available for editing in the composer.

Press `l` in the main transcript to focus the active side conversation or subagent transcript in the right sidebar. Press `h` there to return to the main transcript. If the destination is unavailable, focus stays where it is. Press `i` to return to the focused conversation’s composer.

When a side conversation is open, press Ctrl+L in the main composer to edit the active side conversation. Press Ctrl+H in the side composer to return to the main composer. Web uses Mod+Alt+L and Mod+Alt+H. Each composer keeps its draft and selection. If the destination has no visible, editable composer, focus stays where it is.

When focus returns to the page background, you can scroll by half a page or press `i` to focus the composer if there is a single visible main Session. If focus stays on a composer button after you close a menu, press `i` to resume editing in that same composer, including in a side conversation. Typing `i` in an editor still enters text.

Bindings activate after the first read. Failed reads preserve the last accepted configuration, or use defaults when none exists. Edits, including Restore All, remain disabled while preferences are unreadable. Repair the stored document and reopen the application; reset operations never replace unreadable or future-version data. Write failures preserve active bindings and drafts. Another browser tab's update invalidates open drafts; saving requires reviewing the latest configuration. Browser writes reread first, but simultaneous cross-tab writes remain last-writer-wins.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The Host build emits the Node entry and `./protocol` before Desktop bundles its keyboard integration; the Client pass emits the browser bundle.

Windows and macOS Desktop intercept complete native bindings before local handlers and forward them through the trusted preload. Desktop startup requires the native keyboard bridge on every platform. The adapter intercepts a key release only when it intercepted that key’s initial press. Default and user-saved bindings have identical priority. Commands with `dispatch: 'local'` use DOM input on every platform and respect their declared regions. In an editable area, the window capture listener gives eligible local commands a chance to consume modified keys before the editor changes the draft. Other DOM shortcuts run after local handlers. Composition, dead keys, AltGraph, and consumed input pass through; macOS Web can consume a bound Option+Command+N or Option+Command+E reported as a dead key outside composition without guarding the next input. Web and Linux modal layers block background commands. Held keys repeat an action only when its owner sets `allowRepeat: true`. Other handled repeats stay consumed. The context carries the original DOM input element, including elements inside a shadow root, and supplies `repeat: true` only for repeated keydown input. Owners synchronously resolve their target and retain responsibility for action errors. `ctx.shortcuts.closeWindow()` owns the Desktop keyboard bridge and sends its current accepted revision; Web calls and bridge request failures reject. The pure `./protocol` export has no React, DOM, or Electron dependency and shares validation and serialized persistence between adapters. Explicit overrides displace conflicting new defaults; conflicting explicit overrides are all disabled. Desktop rejects stale revisions and restricts IPC to the current product window and top frame. Rejected adapter calls are logged and returned as save failures; errors while publishing an accepted command catalog propagate to the caller.

DOM fixed-input observers receive composition and consumption flags before application dispatch. Consuming an event makes it unavailable to subsequent observers and commands. Focus, pointer, window blur, composition, modal changes, and locally stopped propagation reset pending DOM sequences. Native chords reset on window blur, focused-frame or configuration changes, composition, recording, and modifier release. Electron can omit keyups after native interception; completing a native binding discards held-key state, so each chord activation needs two fresh presses. Releasing a modifier clears held-key state because macOS may omit character keyup events while Command is held. The adapter removes its listeners and modal observer when disposed; one feature's observer failure does not prevent the remaining observers from receiving input.

Desktop native menus and embedded frames use the same command registry as DOM input. Preload and the client match the focused iframe name or browser webview lease against native input; the client rejects messages from an older configuration. Browser guest input ends when its lease is released, before guest destruction finishes. Native menu selection is explicit and works without a bound accelerator. Two-key chords have no native menu accelerator; their labels remain visible in the shortcut reference. Terminal Ctrl+W/R remains local input outside Windows and macOS Desktop. Explicit native-menu actions retain their modal checks; keyboard bindings use the device dispatch policy.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Web Client](../../../docs/subsystems/web-client.md)
- [UI primitives](../ui-primitives/README.md)
- [Web app bundle](../../bundle/web-app/README.md)

-----

<a id="model-experience"></a>
## Model Experience

None, as the package is a browser-side UI plugin layer that registers nothing model-facing.

#### KV Cache effect

None; this package neither assembles nor sends a provider request.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Feature owners declare the Windows and macOS Web defaults explicitly: Mod+Slash, Mod+Backslash, and Control+Backquote stay two-key combinations; other defaults without Alt use Mod+Alt, and defaults with Alt use Mod+Shift except fullscreen uses Mod+Alt+Enter and session rename uses Mod+Alt+G. Web Settings uses Mod+Alt+Comma, leaving Mod+Comma to the browser. macOS Web leaves Refresh current page unbound by default to preserve browser-specific Command+Option+R actions; its button and explicit user bindings remain available. Mod is Command on macOS and Control on Windows. Windows and macOS accept any three or four distinct modifiers in Web and Desktop. Web also accepts Ctrl+Alt+Left and Ctrl+Alt+Right on every platform, the listed combinations and Mod+Shift combinations; browser or system delivery requires platform testing. Linux Web accepts Mod+Slash, Mod+Shift+Comma, and Mod+Shift+Period. Operating-system shortcuts that do not reach the window cannot be intercepted. Windows and Linux browsers may close the active tab on Control+W before the page receives it. macOS browsers reserve Command+W. A chord does not delay or consume its first key while waiting for the second; a native action or focus change can therefore prevent completion. Command registration or disposal invalidates open edit drafts even when saved preferences are unchanged. Desktop rereads its file on every catalog update; there is no file watcher.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
