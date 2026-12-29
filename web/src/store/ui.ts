import { create } from 'zustand'
import type { CheckPortForwardResponse } from '@/gen/ketui/v1/portforward_pb'
import type { Command } from '@/gen/ketui/v1/commands_pb'
import type { SelRef, SortSpec } from './tabs'

export type Theme = 'light' | 'dark' | 'system'

export type Overlay =
  | { type: 'command'; initial?: string }
  | { type: 'help' }
  | { type: 'history' }
  | { type: 'bookmarks' }
  | { type: 'settings' }
  | { type: 'namespaces' }
  | { type: 'context'; mode: 'new-tab' | 'switch' }
  /** `.`: the custom commands for the cursor row or the Selection (US-7.8). */
  | { type: 'run-menu'; tabId: string; targets: SelRef[] }
  | { type: 'sort'; columns: Array<{ id: string; title: string }>; current?: SortSpec; onPick: (s: SortSpec) => void }
  /** `o` on an Ingress serving several URLs: pick the one to open (US-7.13). */
  | { type: 'urls'; title: string; urls: string[] }

/**
 * Mutating-action dialogs and pickers (features/dialogs). They carry no Context: each target
 * names its own (`SelRef.context`), and a bulk dialog may span several (fleet Tabs).
 */
export type Dialog =
  | { type: 'delete'; tabId: string; target: SelRef }
  | { type: 'scale'; tabId: string; target: SelRef; /** Desired replicas; undefined when the row doesn't carry them (a custom resource). */ current?: number }
  | { type: 'restart'; tabId: string; target: SelRef }
  /** Rollout history and roll back (user-specs US-7.15). */
  | { type: 'rollout'; tabId: string; target: SelRef }
  | { type: 'exec'; tabId: string; target: SelRef; containers: string[]; chooseFirst: boolean }
  | { type: 'logs-pod'; tabId: string; target: SelRef }
  | { type: 'confirm-name'; tabId: string; target: SelRef; verb: string; onConfirm: (name: string) => void; onCancel: () => void }
  | { type: 'bulk'; tabId: string; action: BulkMutation; targets: BulkTarget[]; skipped: SelRef[] }
  | { type: 'port-forward'; tabId: string; target: SelRef; check: CheckPortForwardResponse }
  | { type: 'run-command'; tabId: string; command: Command; targets: SelRef[] }
  /** Debug container on a Pod or a Node (user-specs US-9.3). */
  | { type: 'debug'; tabId: string; target: SelRef; containers: string[]; namespace: string }
  /** Drain one or several Nodes (user-specs §7.9). */
  | { type: 'drain'; tabId: string; targets: SelRef[] }

/** Mutations that can run on a Selection (user-specs §7.6). */
export type BulkMutation = 'delete' | 'restart' | 'scale' | 'cordon' | 'uncordon'

/** One resource of a bulk action; `replicas` is the current desired count (scale). */
export interface BulkTarget {
  sel: SelRef
  replicas?: number
}

interface UiState {
  theme: Theme
  overlay: Overlay | null
  dialog: Dialog | null
  /** The diagnostics panel is open (features/diagnostics). */
  diagnostics: boolean
}

function initialTheme(): Theme {
  try {
    const t = localStorage.getItem('ketui.theme')
    if (t === 'light' || t === 'dark' || t === 'system') return t
  } catch {
    /* ignore */
  }
  return 'system'
}

export const useUi = create<UiState>(() => ({ theme: initialTheme(), overlay: null, dialog: null, diagnostics: false }))

export const ui = {
  open(o: Overlay) {
    useUi.setState({ overlay: o })
  },
  close() {
    useUi.setState({ overlay: null })
  },
  dialog(d: Dialog | null) {
    useUi.setState({ dialog: d })
  },
  toggleDiagnostics(open = !useUi.getState().diagnostics) {
    useUi.setState({ diagnostics: open })
  },
  setTheme(theme: Theme) {
    useUi.setState({ theme })
    try {
      localStorage.setItem('ketui.theme', theme)
    } catch {
      /* ignore */
    }
  },
  cycleTheme() {
    const order: Theme[] = ['system', 'light', 'dark']
    const t = useUi.getState().theme
    ui.setTheme(order[(order.indexOf(t) + 1) % order.length])
  },
}

export function resolvedDark(theme: Theme): boolean {
  if (theme === 'dark') return true
  if (theme === 'light') return false
  return typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches
}
