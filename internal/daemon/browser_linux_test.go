package daemon

import (
	"os"
	"path/filepath"
	"testing"
)

func TestSandboxedDesktopFile(t *testing.T) {
	data := t.TempDir()
	apps := filepath.Join(data, "flatpak", "exports", "share", "applications")
	if err := os.MkdirAll(apps, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(apps, "org.mozilla.firefox.desktop"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if !sandboxedDesktopFile("org.mozilla.firefox.desktop", data, "") {
		t.Fatal("user flatpak not detected")
	}
	if sandboxedDesktopFile("ketui-test-browser.desktop", data, "") {
		t.Fatal("unknown desktop file taken for a sandbox")
	}
}
