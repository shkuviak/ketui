/**
 * The versions shown in the help panel: the UI's (`__APP_VERSION__`, from KETUI_VERSION at build
 * time) and the Backend's when it differs (from SystemService.Hello), or the mock backend.
 */
export function versionLabel(ui: string, backend: string, mock = false): string {
  const base = `KETUI ${ui || 'dev'}`
  if (mock) return `${base} · mock backend`
  if (!backend || backend === ui) return base
  return `${base} · backend ${backend}`
}
