import type { ComponentType } from 'react'
import { Server } from 'lucide-react'
import { ContextsSection } from './ContextsSection'

export interface SettingsSection {
  id: string
  label: string
  icon: ComponentType<{ className?: string }>
  component: ComponentType
}

/** The sections of the settings dialog, in menu order. Add one here to extend it. */
export const SETTINGS_SECTIONS: readonly SettingsSection[] = [{ id: 'contexts', label: 'Contexts', icon: Server, component: ContextsSection }]
