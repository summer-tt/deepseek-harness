import type { ComposerCommandTriggerProps } from '../contract/slots.ts'
import { IconPlusOutlineMedium, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import css from './InputBar.module.css'

/** The command launcher shares its appearance and focus handling across composers. */
export function ComposerCommandTrigger({ label, open, disabled, onToggle, controls, onPress }: ComposerCommandTriggerProps) {
  return <Tooltip label={label} side="top" delayMs={500} portal>
    <button type="button" className={css.add} aria-label={label} aria-haspopup="listbox"
      aria-expanded={open} aria-controls={controls} disabled={disabled}
      onMouseDown={(event) => { event.preventDefault(); onPress?.() }} onClick={onToggle}>
      <IconPlusOutlineMedium size={14} />
    </button>
  </Tooltip>
}
