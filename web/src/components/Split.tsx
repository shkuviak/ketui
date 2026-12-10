import { Children, useCallback, useRef, useState } from 'react'
import { cn } from '@/lib/utils'

/**
 * Resizable split. `sizes` are fractions (sum ≈ 1); `onCommit` is called
 * when a drag ends so the caller can persist per-Layout splitter positions.
 */
export function Split({
  direction,
  sizes,
  onCommit,
  children,
  className,
  min = 0.12,
  flex,
}: {
  direction: 'horizontal' | 'vertical'
  sizes?: number[]
  onCommit?: (sizes: number[]) => void
  children: React.ReactNode
  className?: string
  min?: number
  /**
   * Per-child CSS `flex` overriding the sizes (e.g. a fixed strip, or `0 0 0px` to hide a child
   * while keeping it mounted). With any override, the children can't be resized.
   */
  flex?: Array<string | undefined>
}) {
  const items = Children.toArray(children).filter(Boolean)
  const n = items.length
  const normalized = normalize(sizes, n)
  const [live, setLive] = useState<number[] | null>(null)
  const cur = live ?? normalized
  const fixed = !!flex?.some(Boolean)
  const ref = useRef<HTMLDivElement>(null)

  const onDown = useCallback(
    (i: number, e: React.PointerEvent) => {
      e.preventDefault()
      const el = ref.current
      if (!el) return
      const rect = el.getBoundingClientRect()
      const total = direction === 'horizontal' ? rect.width : rect.height
      const start = direction === 'horizontal' ? e.clientX : e.clientY
      const base = [...cur]
      let latest = base
      const move = (ev: PointerEvent) => {
        const pos = direction === 'horizontal' ? ev.clientX : ev.clientY
        const d = (pos - start) / total
        const a = base[i] + d
        const b = base[i + 1] - d
        if (a < min || b < min) return
        latest = [...base]
        latest[i] = a
        latest[i + 1] = b
        setLive(latest)
      }
      const up = () => {
        window.removeEventListener('pointermove', move)
        window.removeEventListener('pointerup', up)
        document.body.style.cursor = ''
        document.body.style.userSelect = ''
        setLive(null)
        onCommit?.(latest.map((x) => Math.round(x * 1000) / 1000))
      }
      document.body.style.cursor = direction === 'horizontal' ? 'col-resize' : 'row-resize'
      document.body.style.userSelect = 'none'
      window.addEventListener('pointermove', move)
      window.addEventListener('pointerup', up)
    },
    [cur, direction, min, onCommit],
  )

  return (
    <div ref={ref} className={cn('flex min-h-0 min-w-0', direction === 'horizontal' ? 'flex-row' : 'flex-col', className)}>
      {items.map((child, i) => (
        <div key={i} className="contents">
          <div className="relative min-h-0 min-w-0 overflow-hidden" style={{ flex: flex?.[i] ?? `${cur[i]} 1 0px` }}>
            {child}
          </div>
          {i < n - 1 && !fixed && (
            <div
              role="separator"
              aria-orientation={direction === 'horizontal' ? 'vertical' : 'horizontal'}
              onPointerDown={(e) => onDown(i, e)}
              onDoubleClick={() => onCommit?.(normalize(undefined, n))}
              className={cn(
                'group relative z-10 shrink-0 bg-border',
                direction === 'horizontal' ? 'w-px cursor-col-resize' : 'h-px cursor-row-resize',
              )}
            >
              <span
                className={cn(
                  'absolute transition-colors group-hover:bg-accent/50 group-active:bg-accent',
                  direction === 'horizontal' ? '-inset-x-[3px] inset-y-0' : '-inset-y-[3px] inset-x-0',
                )}
              />
            </div>
          )}
        </div>
      ))}
    </div>
  )
}

function normalize(sizes: number[] | undefined, n: number): number[] {
  if (!sizes || sizes.length !== n || sizes.some((s) => !(s > 0))) return Array.from({ length: n }, () => 1 / n)
  const sum = sizes.reduce((a, b) => a + b, 0)
  return sizes.map((s) => s / sum)
}
