import { Context } from '@deepseek-ai/cordis'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SandboxBashExecutor } from '@deepseek-ai/dsh-bash-sandbox'
import Sandbox from '@deepseek-ai/dsh-sandbox-local'
import SandboxPolicy from '@deepseek-ai/dsh-sandbox-policy'
import * as BashEnvPlugin from '@deepseek-ai/dsh-shell-env'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import * as ToolBash from '@deepseek-ai/dsh-tool-bash'
import * as ToolTodo from '@deepseek-ai/dsh-tool-todo'
import * as LlmDeepSeek from '@deepseek-ai/dsh-llm-deepseek-api-key'
import DeepSeekAuth from '@deepseek-ai/dsh-deepseek-auth'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import ToolResultPruner from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import * as SessionCheckpointPolicy from '@deepseek-ai/dsh-session-checkpoint-policy'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import type { BasicCompactionConfig } from '@deepseek-ai/dsh-compaction-basic'

/** Persona for the sandboxed bash scenarios. */
export const SYSTEM_PROMPT = 'You are a coding agent. Use bash for file operations '
  + 'with cat/grep/heredocs; check [exit code: N] markers, '
  + 'and report results briefly.'

/** System prompt for the todo_write e2e: nudges the model to plan with the tool. */
export const TODO_SYSTEM_PROMPT = 'You are a coding agent. For multi-step work, '
  + 'use the todo_write tool to track a task list: send the WHOLE list each call, '
  + 'mark every task being actively worked on in_progress (several at once when '
  + 'work runs in parallel, at least one while work remains), and mark a task '
  + 'completed as soon as it is done.'

/** Options for {@link codingHarness}. */
export interface CodingHarnessOptions {
  /**
   * Deployment persona prefix for the tree (the system-prompt plugin's `personaPrefix`
   * config — per-context, not per-agent). Omitted ⇒ no persona prefix section.
   */
  personaPrefix?: string
  /** No tools are exposed unless the scenario requests one. */
  tool?: 'bash' | 'todo_write'
  /** Durable JSONL storage for resume and compaction. Omit for in-memory sessions. */
  persistenceRoot?: string
  /**
   * Load {@link BasicCompactionEngine} with this config so the compaction e2e can
   * trigger compaction at a small, controlled history size. Omitted ⇒ no
   * compaction plugin (the default suites run without it).
   */
  compact?: BasicCompactionConfig
  /**
   * Test-only context capacity advertised for `deepseek-v4-flash`. Automatic
   * pressure scales the message budget left after the request's reserved
   * output tokens, so this capacity must exceed the advertised output cap.
   */
  modelContextWindow?: number
  /**
   * Test-only per-request output cap advertised for `deepseek-v4-flash`, which
   * the adapter forwards as `max_tokens` and pressure excludes from the
   * capacity above.
   */
  modelMaxTokens?: number
}

/**
 * Mount a headless test context with only the requested tools and services.
 * @param workdir - private workspace for sandboxed bash.
 * @param options - opt-in tool, persona, persistence and compaction settings.
 * @returns The test-owned context. Dispose its fiber before removing the workspace.
 */
export async function codingHarness(workdir: string, options: CodingHarnessOptions = {}): Promise<Context> {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx, {
    workingDirectory: true,
    systemPrompt: { personaPrefix: options.personaPrefix ?? '' },
  })
  await ctx.plugin(AgentLoop, {})
  await ctx.plugin(DeepSeekAuth)
  await ctx.plugin(LlmDeepSeek, {
    ...options.modelContextWindow === undefined && options.modelMaxTokens === undefined ? {} : {
      models: [{
        id: 'deepseek-v4-flash',
        ...options.modelContextWindow === undefined ? {} : { contextWindow: options.modelContextWindow },
        ...options.modelMaxTokens === undefined ? {} : { maxTokens: options.modelMaxTokens },
      }],
    },
  })
  if (options.tool === 'bash') {
    await ctx.plugin(LocalSubprocessRuntime)
    await ctx.plugin(Sandbox, {})
    await ctx.plugin(SandboxPolicy, { mode: 'workspace-write', workspaceRoot: workdir })
    await ctx.plugin(BashEnvPlugin)
    await ctx.plugin(SandboxBashExecutor, { cwd: workdir, timeoutMs: 30_000 })
    await ctx.plugin(ToolBash)
  } else if (options.tool === 'todo_write') {
    await ctx.plugin(ToolTodo, { allowParallelInProgress: true })
  }
  // Compaction is opt-in: only the compaction e2e loads the reusable meter and backend.
  if (options.compact !== undefined) {
    await ctx.plugin(TokenMeter)
    await ctx.plugin(ToolResultPruner)
    await ctx.plugin(BasicCompactionEngine, options.compact)
  }
  if (options.persistenceRoot !== undefined) {
    await ctx.plugin(JsonlSessionPersistence, { root: options.persistenceRoot })
    await ctx.plugin(SessionCheckpointPolicy)
  }
  return ctx
}

export function waitForIdle(ctx: Context, agent: Agent): Promise<void> {
  return new Promise((resolve) => {
    const dispose = ctx.on('agent/status', ({ agent: subject, status }) => {
      if (subject === agent && status === 'idle') {
        dispose()
        resolve()
      }
    })
  })
}

export function finalText(events: readonly SessionEvent[]): string {
  const message = events.findLast(event => event.type === 'assistant/message')
  if (message?.type !== 'assistant/message') return ''
  return message.data.message.content
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('')
}
