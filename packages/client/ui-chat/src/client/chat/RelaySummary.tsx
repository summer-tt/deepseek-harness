/** Clickable summary row for one folded run of relay and root send cards. */
import { memo, type ReactNode } from 'react'
import { IconChevronDownOutlineRegular, IconChevronUpOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { RelayRun } from '../contract/relay-runs.ts'
import type { ChatFlowSlotProps } from '../contract/slots.ts'
import css from './RelaySummary.module.css'

type RelayTranslate = ChatFlowSlotProps['t']

interface RelaySummaryProps {
  readonly run: RelayRun
  readonly open: boolean
  readonly onToggle: () => void
  readonly t: RelayTranslate
}

interface SummarySegment {
  readonly key: string
  readonly content: ReactNode
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

function clockOf(date: Date): string {
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
}

function datedClockOf(date: Date, withYear: boolean): string {
  const day = `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
  return `${withYear ? `${date.getFullYear()}-` : ''}${day} ${clockOf(date)}`
}

/**
 * Format one run's first and last local card times, omitting the uncertain range when either end is absent.
 * @param startTime - First card's call or receive time in ms.
 * @param endTime - Last card's call or receive time in ms.
 * @returns The compact local time label, or undefined when the range is unknown.
 */
function formatRelayRange(
  startTime: number | undefined,
  endTime: number | undefined,
): string | undefined {
  if (startTime === undefined || endTime === undefined) return undefined
  const start = new Date(startTime)
  const end = new Date(endTime)
  const sameYear = start.getFullYear() === end.getFullYear()
  const sameDay = sameYear && start.getMonth() === end.getMonth() && start.getDate() === end.getDate()
  if (sameDay) {
    const first = clockOf(start)
    const last = clockOf(end)
    return first === last ? first : `${first} – ${last}`
  }
  const first = datedClockOf(start, !sameYear)
  const last = datedClockOf(end, !sameYear)
  return first === last ? first : `${first} – ${last}`
}

function summarySegments(run: RelayRun, t: RelayTranslate): readonly SummarySegment[] {
  const segments: SummarySegment[] = []
  const time = formatRelayRange(run.startTime, run.endTime)
  if (time !== undefined) segments.push({ key: 'time', content: <span className={css.time}>{time}</span> })
  if (run.received > 0) {
    segments.push({
      key: 'received',
      content: t(run.received === 1 ? 'relay.received.one' : 'relay.received.other', { count: run.received }),
    })
  }
  if (run.sent > 0) {
    const failed = run.failed > 0
      ? t(run.failed === 1 ? 'relay.failed.one' : 'relay.failed.other', { count: run.failed })
      : undefined
    segments.push({
      key: 'sent',
      content: (
        <>
          {t(run.sent === 1 ? 'relay.sent.one' : 'relay.sent.other', { count: run.sent })}
          {failed !== undefined && <span className={css.failed}>{failed}</span>}
        </>
      ),
    })
  }
  return segments
}

/**
 * Render the summary button that replaces one folded communication run.
 * @param props - Folded run, disclosure state, toggle callback, and locale seat.
 * @returns The native disclosure button retaining its heading while expanded.
 */
export const RelaySummary = memo(function RelaySummary({ run, open, onToggle, t }: RelaySummaryProps) {
  const segments = summarySegments(run, t)
  const separator = t('message.turnProcess.separator')
  return (
    <button
      type="button"
      className={css.summary}
      data-chat-relay-summary=""
      data-open={open || undefined}
      aria-expanded={open}
      onClick={(event) => {
        event.currentTarget.focus()
        onToggle()
      }}
    >
      <span className={css.leading} aria-hidden="true">
        {open ? <IconChevronUpOutlineRegular /> : <IconChevronDownOutlineRegular />}
      </span>
      <span className={css.segments}>
        {segments.map((segment, index) => (
          <span key={segment.key} className={css.segment} data-relay-segment={segment.key}>
            {index > 0 && <span className={css.dot}>{separator}</span>}
            {segment.content}
          </span>
        ))}
      </span>
    </button>
  )
})
