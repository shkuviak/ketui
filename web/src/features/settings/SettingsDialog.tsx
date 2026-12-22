import { useState } from 'react'
import { X } from 'lucide-react'
import { Dialog } from '@/components/ui/dialog'
import { cn } from '@/lib/utils'
import { ui, useUi } from '@/store/ui'
import { SETTINGS_SECTIONS } from './sections'

/** The settings (user-specs §19): a menu of sections, and the chosen one. */
export function SettingsDialog() {
  const open = useUi((s) => s.overlay?.type === 'settings')
  const [sectionId, setSectionId] = useState(SETTINGS_SECTIONS[0].id)
  const section = SETTINGS_SECTIONS.find((s) => s.id === sectionId) ?? SETTINGS_SECTIONS[0]
  const Section = section.component
  return (
    <Dialog open={open} onOpenChange={(o) => !o && ui.close()} scope="overlay:settings" label="Settings" className="flex h-[min(560px,80vh)] w-[min(820px,calc(100vw-32px))]">
      <nav aria-label="Settings sections" className="w-40 shrink-0 border-r border-border bg-bg-subtle p-2">
        <div className="px-2 pt-1 pb-2 text-[13.5px] font-semibold">Settings</div>
        {SETTINGS_SECTIONS.map((s) => (
          <button
            key={s.id}
            type="button"
            aria-current={s.id === section.id ? 'page' : undefined}
            onClick={() => setSectionId(s.id)}
            className={cn('flex h-7 w-full items-center gap-2 rounded-md px-2 text-sm', s.id === section.id ? 'bg-bg-muted font-medium text-fg' : 'text-fg-muted hover:text-fg')}
          >
            <s.icon className="size-3.5" />
            {s.label}
          </button>
        ))}
      </nav>
      <section aria-label={section.label} className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-11 shrink-0 items-center justify-between border-b border-border pr-2 pl-4 text-[13.5px] font-semibold">
          {section.label}
          <button type="button" aria-label="Close settings" onClick={() => ui.close()} className="rounded p-1 text-fg-subtle hover:bg-bg-muted hover:text-fg">
            <X className="size-3.5" />
          </button>
        </header>
        <Section />
      </section>
    </Dialog>
  )
}
