import { useId, useMemo, useState, type FormEvent } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { ACCENTS, accentOf, contextTone, type Accent } from '@/features/contexts/accent'
import { setProtectPattern, updateContext } from '@/features/contexts/contextSettings'
import type { ContextInfo } from '@/gen/ketui/v1/services_pb'
import { cn } from '@/lib/utils'
import { useCluster } from '@/store/cluster'

/** Settings › Contexts (user-specs §19): each Context's accent and protection, and which are Protected by name. */
export function ContextsSection() {
  const contexts = useCluster((s) => s.contexts)
  const pattern = useCluster((s) => s.protectPattern)
  const settingsError = useCluster((s) => s.settingsError)
  const [filter, setFilter] = useState('')
  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase()
    return contexts.filter((c) => c.name.toLowerCase().includes(q)).sort((a, b) => a.name.localeCompare(b.name))
  }, [contexts, filter])
  return (
    <>
      {settingsError && (
        <div role="alert" className="border-b border-border px-4 py-2 text-xs text-error">
          {settingsError}. Fix the file to change settings: until then, these may not be yours.
        </div>
      )}
      <ProtectPatternForm key={pattern} pattern={pattern} />
      <div className="border-b border-border px-4 py-2">
        <Input data-autofocus aria-label="Filter Contexts" placeholder="Filter Contexts…" value={filter} onChange={(e) => setFilter(e.target.value)} />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <table className="w-full text-sm">
          <thead className="sticky top-0 z-10 bg-bg-elevated text-left text-xs text-fg-subtle">
            <tr>
              <th className="px-4 py-1.5 font-medium">Context</th>
              <th className="px-2 font-medium">Accent</th>
              <th className="px-2 text-center font-medium">Confirm changes</th>
              <th className="px-2 pr-4 text-center font-medium">Read-only</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((c) => (
              <ContextRow key={c.name} c={c} />
            ))}
          </tbody>
        </table>
        {!shown.length && <div className="py-6 text-center text-sm text-fg-muted">No Context matches</div>}
      </div>
    </>
  )
}

function ContextRow({ c }: { c: ContextInfo }) {
  const tone = contextTone(c)
  return (
    <tr className="border-t border-border">
      <td className="w-full max-w-0 truncate px-4 py-1.5" title={c.name}>
        <span {...tone} className={cn('mono', tone.className)}>
          {c.name}
        </span>
      </td>
      <td className="px-2">
        <AccentPicker context={c.name} value={accentOf(c)} />
      </td>
      <td className="px-2 text-center">
        <input
          type="checkbox"
          aria-label={`Confirm changes in ${c.name}`}
          title={c.readOnly ? 'Read-only: there is nothing to confirm' : "Type the resource's name before a change"}
          className="accent-accent"
          checked={c.protected}
          disabled={c.readOnly}
          onChange={(e) => void updateContext(c.name, { protected: e.target.checked })}
        />
      </td>
      <td className="px-2 pr-4 text-center">
        <input type="checkbox" aria-label={`${c.name} is read-only`} className="accent-accent" checked={c.readOnly} onChange={(e) => void updateContext(c.name, { readOnly: e.target.checked })} />
      </td>
    </tr>
  )
}

function AccentPicker({ context, value }: { context: string; value: Accent | undefined }) {
  const name = useId()
  return (
    <div role="radiogroup" aria-label={`Accent of ${context}`} className="flex items-center gap-1">
      {[undefined, ...ACCENTS].map((a) => (
        // `relative` keeps the hidden input in its row: otherwise focusing it scrolls the whole dialog.
        <label key={a ?? 'default'} data-accent={a ?? 'default'} title={a ?? 'default'} className="relative flex">
          <input type="radio" name={name} aria-label={a ?? 'default'} className="peer sr-only" checked={a === value} onChange={() => void updateContext(context, { accent: a ?? '' })} />
          <span
            className={cn(
              'size-4 rounded-full border-2 border-bg-elevated peer-checked:ring-2 peer-checked:ring-accent peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-fg',
              a ? 'bg-accent' : 'bg-[linear-gradient(135deg,var(--accent)_50%,var(--bg-muted)_50%)]',
            )}
          />
        </label>
      ))}
    </div>
  )
}

/** Remounted (`key`) when the saved pattern changes, so the draft starts from it. */
function ProtectPatternForm({ pattern }: { pattern: string }) {
  const id = useId()
  const [draft, setDraft] = useState(pattern)
  const [error, setError] = useState('')
  const save = async (e: FormEvent) => {
    e.preventDefault()
    setError(await setProtectPattern(draft))
  }
  return (
    <form onSubmit={(e) => void save(e)} className="border-b border-border px-4 py-3">
      <label htmlFor={id} className="text-sm font-medium">
        Confirm changes when the name matches
      </label>
      <div className="mt-1.5 flex gap-2">
        <Input id={id} className="mono" value={draft} placeholder="none" aria-invalid={!!error} onChange={(e) => setDraft(e.target.value)} />
        <Button type="submit" disabled={draft === pattern}>
          Save
        </Button>
      </div>
      <div className={cn('mt-1 text-xs', error ? 'text-error' : 'text-fg-subtle')} role={error ? 'alert' : undefined}>
        {error || 'A regular expression. Leave it empty for none. The checkboxes below win over it.'}
      </div>
    </form>
  )
}
