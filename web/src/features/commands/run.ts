import { toast } from 'sonner'
import type { Command } from '@/gen/ketui/v1/commands_pb'
import { bulkConfirmName, writableTargets } from '@/features/actions/protection'
import { typingRequired } from '@/features/actions/confirmation'
import { recordRun } from '@/features/journal/record'
import { BULK_CONCURRENCY, runBulk, type BulkResult } from '@/features/actions/bulk'
import { showBulkToast } from '@/features/actions/bulkToast'
import { commandApplies, limiter, startRun, type CommandRun } from '@/store/commands'
import { tabActions, useTabs, type SelRef } from '@/store/tabs'
import { ui } from '@/store/ui'
import { useCluster } from '@/store/cluster'

// Running a custom command from the UI (US-7.8): checks, confirmation, then one run per resource.

function label(t: SelRef) {
  return `${t.kind.kind.toLowerCase()}/${t.name}`
}

function plural(n: number, word: string) {
  return `${n} ${word}${n === 1 ? '' : 's'}`
}

/** Quotes an argv for display, shell-style (the Backend never uses a shell). */
export function shellQuote(argv: string[]): string {
  return argv.map((a) => (a === '' ? "''" : /^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)).join(' ')
}

/** Last word of the flux CLI noun per Flux kind (mirrors config.FluxNoun in the Backend). */
const FLUX_NOUN: Record<string, string> = {
  'kustomize.toolkit.fluxcd.io/Kustomization': 'kustomization',
  'helm.toolkit.fluxcd.io/HelmRelease': 'helmrelease',
  'source.toolkit.fluxcd.io/GitRepository': 'git',
  'source.toolkit.fluxcd.io/HelmRepository': 'helm',
  'source.toolkit.fluxcd.io/OCIRepository': 'oci',
  'source.toolkit.fluxcd.io/Bucket': 'bucket',
  'source.toolkit.fluxcd.io/HelmChart': 'chart',
  'image.toolkit.fluxcd.io/ImageRepository': 'repository',
  'image.toolkit.fluxcd.io/ImageUpdateAutomation': 'update',
}

/**
 * A preview of the command line for one resource (client-side, for the menu and the dialog).
 * The Backend renders the real one; variables the Frontend can't know (Kubeconfig) stay as is.
 */
export function previewArgv(cmd: Command, t: SelRef): string[] {
  const context = t.context
  const kind = useCluster.getState().kinds[context]?.find((k) => k.group === t.kind.group && k.kind === t.kind.kind)
  const vars: Record<string, string> = {
    Name: t.name,
    Namespace: t.namespace,
    Context: context,
    Kind: t.kind.kind,
    Group: t.kind.group,
    Version: kind?.version ?? t.kind.version ?? '',
    FluxKind: FLUX_NOUN[`${t.kind.group}/${t.kind.kind}`] ?? '',
  }
  if (kind) vars.Resource = kind.resource
  vars.APIVersion = vars.Version ? (t.kind.group ? `${t.kind.group}/${vars.Version}` : vars.Version) : ''
  const render = (a: string) =>
    a
      .replace(/\{\{\s*if\s+\.(\w+)\s*\}\}(.*?)\{\{\s*end\s*\}\}/g, (_, k: string, inner: string) => (vars[k] ? inner : ''))
      .replace(/\{\{\s*\.(\w+)\s*\}\}/g, (m, k: string) => vars[k] ?? m)
  // Like the Backend: an argument that renders empty is left out (a literal '' stays).
  return [cmd.command, ...cmd.args.flatMap((a) => (a !== '' && render(a) === '' ? [] : [render(a)]))]
}

/** Last non-empty output line of a run, for toasts. */
export function lastLine(r: CommandRun): string {
  const text = r.output.map((c) => c.text).join('')
  const lines = text.split('\n').filter((l) => l.trim())
  return lines[lines.length - 1] ?? ''
}

/** Whether running needs a dialog: the command asks for it, or it needs the Protected Context typing (`confirmation.tsx`). */
export function needsConfirmation(cmd: Command, targets: readonly SelRef[]): boolean {
  return cmd.confirm || typingRequired(targets, cmd.mutating)
}

/**
 * Entry point (run menu, Command Bar): checks the command can run, asks for confirmation when
 * needed, then runs it on every target it applies to.
 */
export function requestRun(tabId: string, cmd: Command, all: SelRef[]) {
  let targets = all
  if (cmd.mutating) {
    const { writable, readOnly } = writableTargets(all)
    if (!writable.length) return
    if (readOnly.length) toast(`Skipped ${plural(readOnly.length, 'resource')} in read-only Contexts`)
    targets = writable
  }
  if (!cmd.available) {
    toast.error(`Can't run ${cmd.label}`, { description: cmd.unavailableReason })
    return
  }
  const yes = targets.filter((t) => commandApplies(cmd, t.kind))
  const skipped = targets.length - yes.length
  if (!yes.length) {
    toast.warning(`${cmd.label} doesn't apply to the selection`)
    return
  }
  if (skipped) toast(`Skipped ${plural(skipped, 'resource')} ${cmd.label} doesn't apply to`)
  if (needsConfirmation(cmd, yes)) {
    ui.dialog({ type: 'run-command', tabId, command: cmd, targets: yes })
    return
  }
  executeRun(tabId, cmd, yes, [])
}

/**
 * Starts the runs. `confirmNames` holds the typed name for a single target in a Protected
 * Context; for several targets each request carries its own name (the batch was confirmed with
 * a phrase), like bulk mutations.
 */
export function executeRun(tabId: string, cmd: Command, targets: SelRef[], confirmNames: string[]) {
  const confirm = (t: SelRef, i: number) => (cmd.mutating ? (confirmNames[i] ?? bulkConfirmName(t)) : '')
  const inDock = cmd.output !== 'toast'
  // Several resources: at most BULK_CONCURRENCY programs at a time, the others wait (queued).
  const acquire = targets.length > 1 ? limiter(BULK_CONCURRENCY) : undefined
  const runs = targets.map((t, i) => ({ t, run: startRun(t, cmd, confirm(t, i), { inDock, acquire }) }))
  if (inDock) showInDock(tabId, cmd, targets, runs.map((r) => r.run.id))
  void reportRuns(cmd, runs)
}

/** What the dock pane and the toasts need to know about what ran. */
export interface RunMeta {
  id: string
  label: string
}

export function showInDock(tabId: string, cmd: RunMeta, targets: SelRef[], ids: string[]) {
  const tab = useTabs.getState().tabs.find((t) => t.id === tabId)
  const key = (ts: SelRef[]) => ts.map((t) => `${t.context}/${t.kind.group}/${t.kind.kind}/${t.namespace}/${t.name}`).join('|')
  // Re-running on the same resources replaces the output in the same pane.
  const same = tab?.dock.panes.find((p) => p.type === 'command' && p.opts.commandId === cmd.id && key([p.target, ...(p.opts.refs ?? [])]) === key(targets))
  if (same) {
    tabActions.updateDock(tabId, same.id, { runs: ids })
    tabActions.setDock(tabId, { active: same.id })
    tabActions.focus(tabId, 'dock')
    return
  }
  const [first, ...rest] = targets
  tabActions.openDock(tabId, { type: 'command', target: first, opts: { runs: ids, label: cmd.label, commandId: cmd.id, ...(rest.length ? { refs: rest } : {}) } })
}

export async function reportRuns(cmd: RunMeta, runs: Array<{ t: SelRef; run: { done: Promise<CommandRun> } }>) {
  for (const { run } of runs) void run.done.then(recordRun)
  if (runs.length === 1) {
    const r = await runs[0].run.done
    if (r.state === 'cancelled') return
    const what = `${cmd.label} ${label(r.target)}`
    if (r.state === 'ok') toast.success(what, { description: lastLine(r) || undefined })
    else toast.error(`${what} failed`, { description: r.error ? r.error : `exit ${r.code}${lastLine(r) ? ` · ${lastLine(r)}` : ''}`, duration: 10_000 })
    return
  }
  const results: BulkResult<SelRef>[] = await runBulk(
    runs,
    async ({ run }) => {
      const r = await run.done
      if (r.state !== 'ok') throw new Error(r.error ?? `exit ${r.code}${lastLine(r) ? `: ${lastLine(r)}` : ''}`)
    },
    { concurrency: runs.length },
  ).then((rs) => rs.map((x) => ({ ...x, item: x.item.t })))
  if (results.every((x) => x.error === 'cancelled')) return
  showBulkToast(cmd.label, results)
}
