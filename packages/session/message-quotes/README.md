---
description: "Selection controls and previews for explicitly quoted text."
kind: "package-reference"
---

# @deepseek-ai/dsh-message-quotes

English | [中文](README.zh.md)

## Summary

`dsh-message-quotes` registers selection controls and quote previews on the Client. The composer saves the selected Markdown blockquotes with block-local `quoteRanges`. Pasted text beginning with `>` remains ordinary text.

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

The Web bundle mounts this plugin. Its Client entry registers the selection action with `ctx.uiConversation.interactions`, declares the `conversation.chat.selection-actions` child Slot so peer plugins can append secondary actions inside the floating selection pill, and renders quotes through UserText rules. Registrations are removed when the plugin unloads. The selection pill uses the shared floating-surface stroke and shadow.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The shared [Markdown helpers](../../client/ui-primitives/README.md#rendering-agent-output) encode and decode excerpts and validate offsets when joining text blocks. The [quote rule](src/client/quote-rule.ts) reads only the marked ranges. Quote previews render their contents as plain text, including recognized Session labels, with uniform typography and no reference-chip decoration. The transcript displays the blank line beside a quote as a space and each further newline there as a line break, so a sent message keeps the line layout of its draft. Selection eligibility, local positioning, and dismissal belong to the conversation interaction service; [`QuoteSelectionAction`](src/client/QuoteSelection.tsx) extracts its text from the DOM and renders secondary `conversation.chat.selection-actions` entries inside the same clipped pill with `{ readText, clearSelection, dismiss }`. The composer owns QuoteNode editing and serialization.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Session package map](../README.md) — related persistence and projection packages.
- [Conversation subsystem](../../../docs/subsystems/conversation.md) — composer and transcript consumers.

-----

<a id="model-experience"></a>
## Model Experience

### Quoted message text

#### What the model sees

The composer sends selected text as ordinary Markdown blockquotes, with one `> ` prefix per line. The newline run between a quote and adjacent text or another quote is one blank line plus the line breaks typed there. Session-reference and skill processing applies normally to quoted text.

#### Token effect

Quote text and its line prefixes contribute ordinary input tokens.

#### KV Cache effect

The plugin rewrites no history. Consumers append the encoded text as user content after the existing prefix.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Messages with missing or invalid quote offsets retain their original text. The Client cannot infer whether an unmarked command or blockquote came from a selection.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
