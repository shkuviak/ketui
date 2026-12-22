/** The namespaces of each Context as last seen, kept between sessions: the picker has them at once. */
const KEY = 'ketui.namespaces'

export function rememberedNamespaces(): Record<string, string[]> {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(KEY) ?? '{}')
    return v && typeof v === 'object' ? (v as Record<string, string[]>) : {}
  } catch {
    return {}
  }
}

export function rememberNamespaces(context: string, namespaces: string[]) {
  try {
    localStorage.setItem(KEY, JSON.stringify({ ...rememberedNamespaces(), [context]: namespaces }))
  } catch {
    // Storage full or blocked: they load again next time.
  }
}
