import { memo } from 'react'
import { cn } from '@/lib/utils'

/** Tiny inline sparkline (last ~15 minutes). */
export const Sparkline = memo(function Sparkline({
  values,
  width = 44,
  height = 14,
  className,
  max,
}: {
  values: number[]
  width?: number
  height?: number
  className?: string
  max?: number
}) {
  if (values.length < 2) return <svg width={width} height={height} className={className} aria-hidden />
  const top = Math.max(max ?? 0, ...values) || 1
  const step = width / (values.length - 1)
  let d = ''
  values.forEach((v, i) => {
    const x = i * step
    const y = height - 1 - (v / top) * (height - 2)
    d += `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`
  })
  const area = `${d}L${width},${height}L0,${height}Z`
  return (
    <svg width={width} height={height} className={cn('shrink-0 overflow-visible', className)} aria-hidden>
      <path d={area} fill="currentColor" opacity={0.12} />
      <path d={d} fill="none" stroke="currentColor" strokeWidth={1.1} strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  )
})
