// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { expect, it } from 'vitest'
import { createAssembledSessionComposer, installAssembledBootEnv, mountAssembledApp } from './assembled-boot.client.ts'

installAssembledBootEnv()

it('unlocks the open composer when the Host lists the same Session again as idle', async () => {
  const remote = mountAssembledApp()
  const composer = await createAssembledSessionComposer(remote)
  const sessionId = composer.closest('[data-conversation-session]')?.getAttribute('data-conversation-session')
  if (!sessionId) throw new Error('missing Session identity')
  const emit = async (event: string, ...args: unknown[]) => {
    await act(async () => {
      remote.mock.streams.push('$events', { type: 'emit', event, args })
      await remote.mock.streams.drained('$events')
    })
  }
  await emit('api-session/status', sessionId, true)
  await screen.findByRole('button', { name: 'Stop generating' })
  await emit('api-session/removed', sessionId)
  await waitFor(() => { expect(composer.getAttribute('contenteditable')).toBe('false') })
  await emit('api-session/added', { sessionId, updatedAt: Date.now(), blank: false, running: false, cwd: '/tmp/fixture' })
  await waitFor(() => {
    expect(composer.isConnected).toBe(true)
    expect(composer.getAttribute('contenteditable')).toBe('true')
    expect(screen.getByRole('button', { name: 'Send message' })).toBeDefined()
  })
  fireEvent.paste(composer, { clipboardData: { items: [], getData: () => 'After reconnect' } })
  await waitFor(() => { expect(composer.textContent).toBe('After reconnect') })
  fireEvent.keyDown(composer, { key: 'Enter' })
  await waitFor(() => {
    expect(remote.mock.log.calls('session/prompt')).toHaveLength(1)
    expect(composer.textContent).toBe('')
  })
})
