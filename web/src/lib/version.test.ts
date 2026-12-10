import { describe, expect, it } from 'vitest'
import { versionLabel } from './version'

describe('versionLabel', () => {
  it('shows one version when UI and Backend match or the Backend is unknown', () => {
    expect(versionLabel('0.4.0', '0.4.0')).toBe('KETUI 0.4.0')
    expect(versionLabel('0.4.0', '')).toBe('KETUI 0.4.0')
  })
  it('names the Backend version when it differs', () => {
    expect(versionLabel('dev', 'dev-3f2a1c9')).toBe('KETUI dev · backend dev-3f2a1c9')
  })
  it('says when the Backend is the mock', () => {
    expect(versionLabel('', 'x', true)).toBe('KETUI dev · mock backend')
  })
})
