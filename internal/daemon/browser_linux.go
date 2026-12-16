package daemon

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

// RedirectFileWorks reports whether the browser that opens local HTML files can read the runtime
// dir. A snap or flatpak browser (Ubuntu's Firefox is a snap) cannot: it only sees parts of the
// home directory. Those get the login URL directly; the code in it works once, for 2 minutes.
func RedirectFileWorks() bool {
	out, err := exec.Command("xdg-mime", "query", "default", "text/html").Output()
	id := strings.TrimSpace(string(out))
	if err != nil || id == "" || strings.ContainsRune(id, '/') {
		return false // unknown handler: don't risk a page it can't open
	}
	return !sandboxedDesktopFile(id, os.Getenv("XDG_DATA_HOME"), os.Getenv("HOME"))
}

// sandboxedDesktopFile reports whether the desktop file id comes from a snap or flatpak.
func sandboxedDesktopFile(id, dataHome, home string) bool {
	if dataHome == "" && home != "" {
		dataHome = filepath.Join(home, ".local", "share")
	}
	dirs := []string{"/var/lib/snapd/desktop/applications", "/var/lib/flatpak/exports/share/applications"}
	if dataHome != "" {
		dirs = append(dirs, filepath.Join(dataHome, "flatpak", "exports", "share", "applications"))
	}
	for _, d := range dirs {
		if _, err := os.Stat(filepath.Join(d, id)); err == nil {
			return true
		}
	}
	return false
}
