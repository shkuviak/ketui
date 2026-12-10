/**
 * Opens a URL in the user's browser: a new tab in the web UI; in the desktop app, its shell hands
 * external http(s) links to the system browser.
 */
export function openUrl(url: string) {
  window.open(url, '_blank', 'noopener')
}
