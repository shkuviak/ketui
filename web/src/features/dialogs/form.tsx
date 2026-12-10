export function Toggle({ checked, onChange, label, hint, name }: { checked: boolean; onChange: (v: boolean) => void; label: string; hint: string; name: string }) {
  return (
    <label className="flex cursor-default items-start gap-2 py-1 text-sm">
      <input type="checkbox" name={name} className="mt-0.5 accent-[var(--color-accent)]" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span>
        {label}
        <span className="block text-xs text-fg-subtle">{hint}</span>
      </span>
    </label>
  )
}
