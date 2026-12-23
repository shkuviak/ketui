import { useMemo } from 'react'
import { fuzzyIndices } from '@/lib/fuzzy'

/** A text with the letters a fuzzy query matched. */
export function Highlight({ text, query }: { text: string; query: string }) {
  const idx = useMemo(() => (query ? new Set(fuzzyIndices(query, text)) : null), [query, text])
  if (!idx || idx.size === 0) return <>{text}</>
  return (
    <>
      {[...text].map((ch, i) =>
        idx.has(i) ? (
          <mark key={i} className="rounded-[2px] bg-accent-soft text-accent">
            {ch}
          </mark>
        ) : (
          ch
        ),
      )}
    </>
  )
}
