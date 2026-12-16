//! KETUI desktop shell: shows the web Frontend in its own window.
//!
//! The window first shows a local splash page while a background thread runs the bundled
//! `ketui --no-open` (the same launcher as the CLI: it reuses a compatible Backend or starts one)
//! and reads the Backend URL it prints. The window then navigates to that URL, so the Frontend
//! runs exactly as in a browser: same origin, same login code and session cookie (ADR 0005).

// No console window next to the app on Windows (release builds).
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod backend;
mod login_env;

use std::sync::{Arc, Mutex};

use serde::Serialize;
use tauri::webview::NewWindowResponse;
use tauri::{AppHandle, Manager, State, Url, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_opener::OpenerExt;

/// What the splash page shows; polled with `backend_status`.
#[derive(Clone, Default, Serialize)]
#[serde(tag = "state", rename_all = "lowercase")]
enum Status {
    #[default]
    Starting,
    Ready,
    Error {
        message: String,
    },
}

#[derive(Default)]
struct Shared {
    status: Mutex<Status>,
    /// Origins (scheme://host:port) the window may show besides the splash page: the Backend's.
    allowed: Mutex<Vec<String>>,
}

impl Shared {
    fn set(&self, s: Status) {
        *self.status.lock().unwrap() = s;
    }

    fn allows(&self, url: &Url) -> bool {
        if is_local(url) || url.scheme() == "about" {
            return true;
        }
        // `tauri dev` may serve the splash page from a localhost dev server.
        if cfg!(debug_assertions) && matches!(url.host_str(), Some("localhost" | "127.0.0.1")) {
            return true;
        }
        let origin = url.origin().ascii_serialization();
        self.allowed.lock().unwrap().iter().any(|o| *o == origin)
    }
}

/// The app's own assets: tauri://localhost (macOS, Linux) or http(s)://tauri.localhost (Windows).
fn is_local(url: &Url) -> bool {
    url.scheme() == "tauri" || url.host_str() == Some("tauri.localhost")
}

/// Opens a link in the system browser (or mail client) instead of the app window.
fn open_external(app: &AppHandle, url: &Url) {
    if matches!(url.scheme(), "http" | "https" | "mailto") {
        if let Err(e) = app.opener().open_url(url.as_str(), None::<&str>) {
            eprintln!("ketui-desktop: cannot open {url}: {e}");
        }
    }
}

#[tauri::command]
fn backend_status(shared: State<'_, Arc<Shared>>) -> Status {
    shared.status.lock().unwrap().clone()
}

#[tauri::command]
fn retry_backend(app: AppHandle, shared: State<'_, Arc<Shared>>) {
    if matches!(*shared.status.lock().unwrap(), Status::Error { .. }) {
        start(app, shared.inner().clone());
    }
}

/// Starts (or reuses) the Backend on a background thread, then shows it in the main window.
fn start(app: AppHandle, shared: Arc<Shared>) {
    shared.set(Status::Starting);
    std::thread::spawn(move || {
        let url = backend::launch().and_then(|u| Url::parse(&u).map_err(|e| format!("the backend printed an invalid URL {u:?}: {e}")));
        let status = match url {
            Ok(url) => {
                shared.allowed.lock().unwrap().push(url.origin().ascii_serialization());
                match app.get_webview_window("main").map(|w| w.navigate(url)) {
                    Some(Ok(())) | None => Status::Ready,
                    Some(Err(e)) => Status::Error { message: format!("cannot open the backend page: {e}") },
                }
            }
            Err(message) => Status::Error { message },
        };
        shared.set(status);
    });
}

/// Lets the page call window.open without a user gesture, e.g. `o` opening an Ingress URL once
/// the Backend has answered (after an await, the keypress no longer counts). WebKitGTK blocks such
/// popups by default, and silently. Nothing opens in the app: on_new_window hands every popup to
/// the system browser.
#[cfg(target_os = "linux")]
fn allow_popups(window: &tauri::WebviewWindow) {
    use webkit2gtk::{SettingsExt, WebViewExt};
    let _ = window.with_webview(|webview| {
        if let Some(settings) = WebViewExt::settings(&webview.inner()) {
            settings.set_javascript_can_open_windows_automatically(true);
        }
    });
}

/// WebView2 (Windows) doesn't block them. macOS (WKWebView) does: not handled yet.
#[cfg(not(target_os = "linux"))]
fn allow_popups(_window: &tauri::WebviewWindow) {}

fn main() {
    let shared = Arc::new(Shared::default());
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .manage(shared.clone())
        .invoke_handler(tauri::generate_handler![backend_status, retry_backend])
        .setup(move |app| {
            let handle = app.handle().clone();
            let (nav_app, nav_shared) = (handle.clone(), shared.clone());
            let popup_app = handle.clone();
            let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("KETUI")
                .inner_size(1440.0, 900.0)
                .min_inner_size(800.0, 500.0)
                // Only the splash page and the Backend load in the window; other links open in
                // the system browser.
                .on_navigation(move |url| {
                    if nav_shared.allows(url) {
                        return true;
                    }
                    open_external(&nav_app, url);
                    false
                })
                // window.open (port-forward links, docs): the system browser, never a new webview.
                .on_new_window(move |url, _features| {
                    open_external(&popup_app, &url);
                    NewWindowResponse::Deny
                })
                // The Frontend names the active Context in its document title.
                .on_document_title_changed(|window, title| {
                    let _ = window.set_title(&title);
                })
                .build()?;
            allow_popups(&window);
            start(handle, shared.clone());
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running the KETUI desktop app");
}
