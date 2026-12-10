//! The user's login-shell environment, for the Backend.
//!
//! An app started from the Dock, Finder or a desktop launcher does not get what the user's shell
//! profile sets: PATH additions (kubectl, flux, exec credential plugins such as gcloud, aws or
//! kubelogin), KUBECONFIG, cloud profiles. The Backend needs all of them, so it gets the
//! environment of `$SHELL -ilc env`. Windows apps already get the user's environment.

/// Variables to set on the launcher; empty when nothing needs fixing or the shell failed.
#[cfg(not(unix))]
pub fn get() -> Vec<(String, String)> {
    Vec::new()
}

#[cfg(unix)]
pub fn get() -> Vec<(String, String)> {
    // Started from a terminal: this environment already is the user's.
    if std::env::var_os("TERM").is_some() {
        return Vec::new();
    }
    let shell = std::env::var("SHELL").ok().filter(|s| !s.is_empty()).unwrap_or_else(|| {
        if cfg!(target_os = "macos") { "/bin/zsh" } else { "/bin/sh" }.to_owned()
    });
    imp::read(&shell, std::time::Duration::from_secs(5)).unwrap_or_else(|| {
        eprintln!("ketui-desktop: could not read the environment of {shell}; using the app's own");
        Vec::new()
    })
}

#[cfg(unix)]
mod imp {
    use std::io::Read;
    use std::process::{Command, Stdio};
    use std::sync::mpsc;
    use std::time::Duration;

    const MARK: &str = "__KETUI_ENV_MARK__";
    /// Shell-session variables that must not leak into the Backend.
    const SKIP: &[&str] = &["PWD", "OLDPWD", "SHLVL", "_", "TERM", "PS1", "PS2"];

    pub fn read(shell: &str, timeout: Duration) -> Option<Vec<(String, String)>> {
        // The mark is printed in two halves: some shells (dash) set $_ to the previous command's
        // last argument, and `env` would print a whole mark inside the output.
        let (a, b) = MARK.split_at(MARK.len() / 2);
        let script = format!("printf '%s%s' {a} {b}; env; printf '%s%s' {a} {b}");
        let mut child = Command::new(shell)
            .args(["-ilc", &script])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .ok()?;
        let mut stdout = child.stdout.take()?;
        let (tx, rx) = mpsc::channel();
        // Read up to the closing mark, not to EOF: a profile may start a background program
        // (an ssh-agent…) that keeps the pipe open.
        std::thread::spawn(move || {
            let (mut buf, mut chunk) = (Vec::new(), [0u8; 8192]);
            loop {
                match stdout.read(&mut chunk) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => buf.extend_from_slice(&chunk[..n]),
                }
                if String::from_utf8_lossy(&buf).matches(MARK).count() >= 2 {
                    break;
                }
            }
            let _ = tx.send(String::from_utf8_lossy(&buf).into_owned());
        });
        let out = rx.recv_timeout(timeout);
        let _ = child.kill();
        let _ = child.wait();
        parse(&out.ok()?)
    }

    fn parse(out: &str) -> Option<Vec<(String, String)>> {
        let mut parts = out.split(MARK);
        let body = parts.nth(1)?;
        parts.next()?; // the closing mark: the output is complete
        let vars: Vec<_> = body
            .lines()
            .filter_map(|l| l.split_once('='))
            .filter(|(k, _)| !k.is_empty() && k.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') && !SKIP.contains(k))
            .map(|(k, v)| (k.to_owned(), v.to_owned()))
            .collect();
        (!vars.is_empty()).then_some(vars)
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn parses_between_marks() {
            let out = format!("motd\n{MARK}PATH=/a:/b\nPWD=/x\nMULTI=one\ntwo\nKUBECONFIG=/k=v\n{MARK}trailing");
            let vars = parse(&out).unwrap();
            assert_eq!(
                vars,
                vec![("PATH".into(), "/a:/b".into()), ("MULTI".into(), "one".into()), ("KUBECONFIG".into(), "/k=v".into())]
            );
        }

        #[test]
        fn rejects_truncated_output() {
            assert!(parse(&format!("{MARK}PATH=/a")).is_none());
        }

        #[test]
        fn reads_from_sh() {
            let vars = read("/bin/sh", Duration::from_secs(5)).unwrap();
            assert!(vars.iter().any(|(k, _)| k == "PATH"));
        }
    }
}
