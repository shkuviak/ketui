import { cn } from '@/lib/utils'
import type { HealthName } from '@/lib/k8s'
import { healthTextClass } from '@/lib/health'

const glyph: Record<HealthName, string> = { ok: '●', progressing: '◐', warning: '▲', error: '✖', unknown: '○' }

/** Coloured health glyph (US-5.7): ● ok, ◐ progressing, ▲ warning, ✖ error, ○ unknown. */
export function HealthDot({ health, className, pulse }: { health: HealthName; className?: string; pulse?: boolean }) {
  return (
    <span
      aria-label={health}
      className={cn(
        'inline-flex w-3 shrink-0 justify-center text-[10px] leading-none',
        health === 'warning' && 'text-[9px]',
        health === 'error' && 'text-[9.5px] font-bold',
        healthTextClass(health),
        pulse && health === 'progressing' && 'animate-pulse-soft',
        className,
      )}
    >
      {glyph[health]}
    </span>
  )
}
