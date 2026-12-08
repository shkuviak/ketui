import { describe, expect, it } from 'vitest'
import { create } from '@bufbuild/protobuf'
import { ColumnSchema, ColumnType } from '@/gen/ketui/v1/types_pb'
import { fitColumns, specForColumn, STATUS_MIN, wantsGenericStatus, type ColSpec } from './fit'

const OPTS = { gap: 12, padding: 24 }
const col = (key: string, title: string, type = ColumnType.STRING, priority = 0) => create(ColumnSchema, { key, title, type, priority })

// Pods: name (flex) · ready · status · restarts · node(p2) · ip(p3) · age · cpu · mem
const pods: ColSpec[] = [
  { id: 'name', min: 160, grow: 0, priority: 0, flex: true },
  { id: 'ready', min: 50, max: 64, grow: 0.1, priority: 0 },
  { id: 'status', min: STATUS_MIN, max: 150, grow: 0.1, priority: 0 },
  { id: 'restarts', min: 68, max: 80, grow: 0.1, priority: 0 },
  { id: 'node', min: 110, max: 260, grow: 1, priority: 2 },
  { id: 'ip', min: 96, max: 120, grow: 0.3, priority: 3 },
  { id: 'age', min: 52, max: 64, grow: 0, priority: 0 },
  { id: 'cpu', min: 128, max: 128, grow: 0, priority: 0.5 },
  { id: 'mem', min: 128, max: 128, grow: 0, priority: 0.5 },
]

const total = (fit: { width: number }[]) => fit.reduce((a, c) => a + c.width, 0) + OPTS.padding + OPTS.gap * (fit.length - 1)
const ids = (fit: { id: string }[]) => fit.map((c) => c.id)

describe('fitColumns', () => {
  it('shows everything on a wide pane and fills it exactly, extra going mostly to the flexible column', () => {
    const fit = fitColumns(pods, 1600, OPTS)
    expect(ids(fit)).toEqual(ids(pods))
    expect(total(fit)).toBe(1600)
    const w = Object.fromEntries(fit.map((c) => [c.id, c.width]))
    expect(w.cpu).toBe(128)
    expect(w.mem).toBe(128)
    expect(w.status).toBeLessThanOrEqual(150)
    expect(w.name).toBeGreaterThan(w.node)
  })

  it('hides the highest priority first until the minimum widths fit (never clips)', () => {
    // 930px: the Pods primary pane from the visual review — IP (3) has to go, Node (2) still fits.
    const fit = fitColumns(pods, 930, OPTS)
    expect(ids(fit)).toEqual(['name', 'ready', 'status', 'restarts', 'node', 'age', 'cpu', 'mem'])
    expect(total(fit)).toBeLessThanOrEqual(930)
    for (const c of fit) expect(c.width).toBeGreaterThanOrEqual(pods.find((p) => p.id === c.id)!.min)
  })

  it('drops kind-optional columns before sparkline columns, sparklines as a whole, then rightmost priority-0 columns', () => {
    expect(ids(fitColumns(pods, 820, OPTS))).toEqual(['name', 'ready', 'status', 'restarts', 'age', 'cpu', 'mem'])
    expect(ids(fitColumns(pods, 700, OPTS))).toEqual(['name', 'ready', 'status', 'restarts', 'age', 'cpu'])
    expect(ids(fitColumns(pods, 560, OPTS))).toEqual(['name', 'ready', 'status', 'restarts', 'age'])
    expect(ids(fitColumns(pods, 420, OPTS))).toEqual(['name', 'ready', 'status'])
  })

  it('never hides the flexible column, even on a tiny pane', () => {
    const fit = fitColumns(pods, 150, OPTS)
    expect(ids(fit)).toEqual(['name'])
    expect(fit[0].width).toBe(150 - OPTS.padding)
  })

  it('keeps the status column wide enough for CrashLoopBackOff whenever it is shown', () => {
    for (let w = 300; w <= 1600; w += 37) {
      const s = fitColumns(pods, w, OPTS).find((c) => c.id === 'status')
      if (s) expect(s.width).toBeGreaterThanOrEqual(STATUS_MIN)
    }
  })

  it('never exceeds the pane width', () => {
    for (let w = 200; w <= 2000; w += 13) expect(total(fitColumns(pods, w, OPTS))).toBeLessThanOrEqual(w)
  })
})

describe('column specs', () => {
  it('makes Message the flexible column of Events and lets Type go before Reason', () => {
    const msg = specForColumn(col('message', 'Message'), 'Event')
    expect(msg.flex).toBe(true)
    expect(specForColumn(col('message', 'Message'), 'Pod').flex).toBe(false)
    expect(specForColumn(col('type', 'Type'), 'Event').priority).toBeGreaterThan(specForColumn(col('reason', 'Reason'), 'Event').priority)
  })

  it('sizes the header so it does not truncate', () => {
    expect(specForColumn(col('restarts', 'Restarts', ColumnType.NUMBER), 'Pod').min).toBeGreaterThanOrEqual(60)
    expect(specForColumn(col('status', 'Status'), 'Pod').min).toBe(STATUS_MIN)
  })

  it('skips the generic Status column for Events and kinds with a status-like column', () => {
    expect(wantsGenericStatus('Event', [col('reason', 'Reason')])).toBe(false)
    expect(wantsGenericStatus('Pod', [col('status', 'Status')])).toBe(false)
    expect(wantsGenericStatus('Deployment', [col('ready', 'Ready')])).toBe(true)
  })
})
