import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { ScaleDialog } from './ScaleDialog'
import type { SelRef } from '@/store/tabs'

const target: SelRef = { context: 'staging', namespace: 'payments', name: 'web', uid: 'u1', kind: { group: 'example.com', version: 'v1', kind: 'Widget' } }

describe('ScaleDialog', () => {
  afterEach(cleanup)

  it('pre-fills the current replica count', () => {
    render(<ScaleDialog d={{ type: 'scale', tabId: 't', target, current: 3 }} />)
    expect((screen.getByLabelText('Replicas') as HTMLInputElement).value).toBe('3')
    expect(screen.getByText('Currently 3 replicas.')).toBeTruthy()
  })

  it('leaves the count empty when it is unknown (a custom resource): ↵ cannot scale to 0', () => {
    render(<ScaleDialog d={{ type: 'scale', tabId: 't', target }} />)
    expect((screen.getByLabelText('Replicas') as HTMLInputElement).value).toBe('')
    expect(screen.getByText(/replica count is unknown/)).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Scale' }) as HTMLButtonElement).disabled).toBe(true)
  })
})
