//go:build !linux && !darwin

package daemon

// RedirectFileWorks reports whether to open a local redirect file instead of the login URL. On
// Windows other users can't read a process's command line, and the .html handler may not be the
// browser, so the URL is opened directly.
func RedirectFileWorks() bool { return false }
