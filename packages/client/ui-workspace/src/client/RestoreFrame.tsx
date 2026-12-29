/** Startup restoration in the sessionless main conversation. */
import type { ReactNode } from 'react'
import { FISH_LOGO_PATH, FISH_LOGO_VIEWBOX } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsHooks, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { hostKey } from './draft-picker.ts'
import type { HeroHostInjected } from './HeroHost.tsx'
import type { UiWorkspaceService } from './navigation.ts'
import css from './RestoreFrame.module.css'

type Props = PropsRuntime<'conversation.hero.frame'> & PropsLocale<'workspace'>
  & PropsHooks<HeroHostInjected['hooks'] & { waitingSession: UiWorkspaceService['waitingSession'] }>
  & { children: ReactNode; cancelRestore: () => void }

function Whale() {
  return <div className={css.art} aria-hidden="true">
    <svg className={css.stars} viewBox="0 0 160 80" fill="currentColor">
      <path d="M31 21q1 7 7 7-6 0-7 7-1-7-7-7 6 0 7-7M125 34q1 5 5 5-4 0-5 5-1-5-5-5 4 0 5-5" />
      <circle cx="118" cy="12" r="2.5" /><circle cx="42" cy="48" r="2" />
    </svg>
    <svg className={css.whale} viewBox={`0 0 ${FISH_LOGO_VIEWBOX.width} ${FISH_LOGO_VIEWBOX.height}`} fill="currentColor">
      <path d={FISH_LOGO_PATH} />
    </svg>
  </div>
}

/**
 * Keep the resident editor mounted while waiting for the initial selection.
 * @param props - Home state, Host directory, navigation action and scroll body.
 * @returns The restoration status or the interactive conversation.
 */
export function RestoreFrame(props: Props) {
  const waiting = props.useWaitingSession(value => props.draftAvailable ? value : null)
  const opening = props.useOpeningHero(value => !!waiting && !!value)
  const empty = props.useEmptyHero(value => !!waiting && !!value)
  const ref = waiting?.host
  const label = props.useHeroHosts(directory => ref && directory.hosts.find(info => hostKey(info.ref) === hostKey(ref))?.label)
  const show = !!waiting && !opening && !empty
  return <>
    <div className={css.content} inert={show}>{props.children}</div>
    <div className={css.screen} aria-hidden={!show}>
      {show && <div className={css.stack}>
        <Whale />
        <div role="status" aria-atomic="true">
          <div className={css.title}>{props.t('hero.waitingSession')}</div>
          {label && <div className={css.host}>
            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6">
              <rect x="2" y="4" width="20" height="14" rx="3" /><path d="M8 21h8M12 18v3" />
            </svg>
            <bdi>{label}</bdi>
          </div>}
        </div>
        <button type="button" className={css.cancel} onClick={props.cancelRestore}>{props.t('hero.cancelRestore')}</button>
      </div>}
    </div>
  </>
}
