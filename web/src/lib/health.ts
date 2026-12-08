import type { HealthName } from './k8s'

const color: Record<HealthName, string> = {
  ok: 'text-ok',
  progressing: 'text-progressing',
  warning: 'text-warning',
  error: 'text-error',
  unknown: 'text-unknown',
}

export function healthTextClass(h: HealthName) {
  return color[h]
}
