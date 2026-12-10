# 5. The desktop app is a Tauri shell that loads the Backend's own URL

Date: 2026-12-09
Status: Accepted

## Context

Users want KETUI in its own window, with its own Dock / taskbar entry and without browser tabs and browser shortcuts around it, on Linux, macOS and Windows. ADR 0002 deferred a desktop wrapper. The web Frontend assumes it is served by the Backend: it calls `location.origin`, tunnels RPC over `/ws/rpc`, and authenticates with the session token from the launch URL, then a cookie. The Backend checks `Origin` and `Host` (ADR 0001).

The options were:
- bundle the Frontend in the desktop app and call the Backend cross-origin. This needs CORS, per-platform origins (`tauri://localhost`, `http://tauri.localhost`), and a token passed some other way than a cookie.
- have the window load the Backend's URL, exactly like the browser does.

## Decision

`desktop/` is a Tauri v2 app. The `ketui` binary is bundled as a sidecar (`externalBin`). On start, the window shows a local splash page, and a background thread runs `ketui --no-open`: the same launcher as the CLI, which reuses a compatible Backend or starts one, then prints the URL. The window then navigates to that URL.

- The window may show only the splash page and the Backend's origin. Other links, and `window.open` (port-forward links), open in the system browser.
  On Linux, the webview may call `window.open` without a user gesture: `o` opens an Ingress URL only once the Backend has answered, and WebKitGTK would silently block it. macOS (WKWebView) still blocks such popups.
- The Backend's page is a remote origin with no Tauri IPC. Only the splash page can call the app's two commands (status, retry).
- Apps started from the Dock, Finder or a desktop launcher do not get the user's shell profile. On macOS and Linux, the app reads the environment of `$SHELL -ilc env` and passes it to the launcher, so the Backend finds `kubectl`, `flux`, exec credential plugins and `KUBECONFIG`.
- The window title follows the document title (the active Context).
- The Backend builds and runs on Windows: the lock is `LockFileEx`, the Backend starts detached with no console, and stopping it is a kill. Windows has no SIGTERM for console-less processes.

## Consequences

- The Frontend needs no change and has one code path: browser, SSH port forward and desktop all load the same page.
- The desktop app and the CLI share one Backend and one watch cache. Closing the window does not stop the Backend; it still exits when idle (ADR 0001).
- Native features (menus, tray, notifications, global shortcuts) need IPC from a remote origin. That means a capability with `remote.urls` for the Backend's origin, which changes on each start. This is left for later.
- On Windows, an installer cannot replace `ketui.exe` while the Backend runs. On Linux, the AppImage's Backend runs from the mounted image after the window closes.
- Release builds are unsigned for now. macOS Gatekeeper and Windows SmartScreen will warn.
