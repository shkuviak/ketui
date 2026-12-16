package daemon

// RedirectFileWorks reports whether the browser can open a local redirect file: on macOS `ps`
// shows every user's process arguments, so the login URL goes through the file.
func RedirectFileWorks() bool { return true }
