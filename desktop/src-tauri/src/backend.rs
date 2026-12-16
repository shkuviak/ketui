//! Runs the bundled `ketui` launcher to get the Backend URL.

use std::path::PathBuf;
use std::process::{Command, Stdio};

/// Makes sure a compatible Backend runs and returns its URL (with a single-use login code).
///
/// `KETUI_URL` skips the launcher (e.g. the Vite dev server of `task dev`), and `KETUI_BIN`
/// replaces the bundled binary. Arguments given to the app (`--kubeconfig`, `--restart`…) are
/// passed on to the launcher.
pub fn launch() -> Result<String, String> {
    if let Some(url) = std::env::var("KETUI_URL").ok().filter(|u| !u.is_empty()) {
        return Ok(url);
    }
    let bin = sidecar()?;
    let mut cmd = Command::new(&bin);
    cmd.arg("--no-open")
        .args(std::env::args().skip(1).filter(|a| !a.starts_with("-psn_")))
        .envs(crate::login_env::get())
        .stdin(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    // The launcher exits once the Backend answers; the Backend itself is detached and writes
    // its output to its own log, so this does not wait for it.
    let out = cmd.output().map_err(|e| format!("cannot run {}: {e}", bin.display()))?;
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    if !stderr.trim().is_empty() {
        eprintln!("{}", stderr.trim_end());
    }
    if !out.status.success() {
        return Err(format!("{} --no-open failed ({}):\n{}", bin.display(), out.status, join(&stderr, &stdout)));
    }
    stdout
        .lines()
        .rev()
        .map(str::trim)
        .find(|l| l.starts_with("http://") || l.starts_with("https://"))
        .map(str::to_owned)
        .ok_or_else(|| format!("{} printed no URL:\n{}", bin.display(), join(&stderr, &stdout)))
}

/// The `ketui` binary next to this executable (Tauri puts `externalBin` there, without the
/// target-triple suffix).
fn sidecar() -> Result<PathBuf, String> {
    if let Some(p) = std::env::var_os("KETUI_BIN").filter(|p| !p.is_empty()) {
        return Ok(p.into());
    }
    let exe = std::env::current_exe().map_err(|e| format!("cannot find this executable: {e}"))?;
    let dir = exe.parent().ok_or("this executable has no directory")?;
    let bin = dir.join(format!("ketui{}", std::env::consts::EXE_SUFFIX));
    if bin.exists() {
        Ok(bin)
    } else {
        Err(format!("the backend binary is missing: {}", bin.display()))
    }
}

fn join(a: &str, b: &str) -> String {
    [a.trim(), b.trim()].iter().filter(|s| !s.is_empty()).copied().collect::<Vec<_>>().join("\n")
}
