import { useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { Button } from '../components/ui/button'

export type SettingsSectionId = 'general' | 'voice' | 'permissions' | 'privacy' | 'activity' | 'shortcuts' | 'api_key'

export interface SettingsSection {
  id: SettingsSectionId
  label: string
  /** Rendered only while the section is selected, so a closed Ledger or Diagnostics section loads nothing. */
  content: ReactNode
}

/**
 * Everything the user can configure, in one place (T-504). The sections are the existing panels, moved here
 * and not copied. Choosing a section is a click or a key press; nothing in here can be reached by voice.
 * The section list is a tab strip: arrow keys (and Home and End) move between sections, Tab moves into the content.
 */
export function SettingsWindow({ sections, initial, onClose }: { sections: SettingsSection[]; initial?: SettingsSectionId; onClose: () => void }) {
  const [selected, setSelected] = useState<SettingsSectionId>(initial ?? sections[0]?.id ?? 'general')
  const base = useId()
  const tabs = useRef<Array<HTMLButtonElement | null>>([])
  const index = Math.max(0, sections.findIndex((s) => s.id === selected))
  const current = sections[index]

  function move(event: KeyboardEvent<HTMLButtonElement>) {
    const last = sections.length - 1
    let target = -1
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') target = index === last ? 0 : index + 1
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') target = index === 0 ? last : index - 1
    else if (event.key === 'Home') target = 0
    else if (event.key === 'End') target = last
    const next = sections[target]
    if (!next) return
    event.preventDefault()
    setSelected(next.id)
    tabs.current[target]?.focus()
  }

  return (
    <section data-panel="settings" aria-labelledby={`${base}-title`} className="flex flex-col gap-4">
      <div className="flex items-center justify-between gap-3">
        <h2 id={`${base}-title`} tabIndex={-1} data-settings-title className="text-base font-semibold outline-none">
          Settings
        </h2>
        <Button type="button" size="sm" variant="outline" onClick={onClose}>
          Done
        </Button>
      </div>
      <div className="flex flex-col gap-4 sm:flex-row">
        <div role="tablist" aria-label="Settings sections" aria-orientation="vertical" className="flex flex-row flex-wrap gap-1 sm:w-44 sm:flex-col sm:flex-nowrap">
          {sections.map((section, i) => (
            <button
              key={section.id}
              ref={(node) => {
                tabs.current[i] = node
              }}
              type="button"
              role="tab"
              id={`${base}-tab-${section.id}`}
              aria-selected={section.id === selected}
              aria-controls={`${base}-panel`}
              tabIndex={section.id === selected ? 0 : -1}
              data-section={section.id}
              onClick={() => setSelected(section.id)}
              onKeyDown={move}
              className={`h-9 rounded-lg px-3 text-left text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-primary ${section.id === selected ? 'bg-primary text-primary-foreground' : 'hover:bg-muted'}`}
            >
              {section.label}
            </button>
          ))}
        </div>
        <div id={`${base}-panel`} role="tabpanel" aria-labelledby={current ? `${base}-tab-${current.id}` : undefined} className="min-w-0 flex-1">
          {current?.content}
        </div>
      </div>
    </section>
  )
}
