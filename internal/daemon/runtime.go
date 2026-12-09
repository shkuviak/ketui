// Package daemon manages the Backend process: the runtime dir (backend.json, socket, lock), the
// launcher that reuses/restarts/spawns the Backend, and the Backend's serve loop with idle shutdown.
package daemon

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"runtime/debug"
	"syscall"
	"time"

	"ketui/internal/config"
)

// Version is set with -ldflags "-X ketui/internal/daemon.Version=…". A "dev" build is refined
// from its VCS stamp at init (see DevVersion), so a rebuilt binary restarts an older Backend.
var Version = "dev"

func init() {
	if Version == "dev" {
		Version = DevVersion()
	}
}

// DevVersion derives a version for an unreleased build: dev-<12-char vcs.revision>, plus
// -dirty-<binary mtime, UTC> when the working tree was modified. It returns "dev" (compatible
// with anything) when the binary carries no VCS stamp, e.g. go test or go run.
func DevVersion() string {
	bi, ok := debug.ReadBuildInfo()
	if !ok {
		return "dev"
	}
	settings := map[string]string{}
	for _, s := range bi.Settings {
		settings[s.Key] = s.Value
	}
	var mtime time.Time
	if settings["vcs.modified"] == "true" {
		if exe, err := os.Executable(); err == nil {
			if fi, err := os.Stat(exe); err == nil {
				mtime = fi.ModTime()
			}
		}
	}
	return devVersionFrom(settings, mtime)
}

func devVersionFrom(settings map[string]string, mtime time.Time) string {
	rev := settings["vcs.revision"]
	if rev == "" {
		return "dev"
	}
	if len(rev) > 12 {
		rev = rev[:12]
	}
	v := "dev-" + rev
	if settings["vcs.modified"] == "true" {
		v += "-dirty"
		if !mtime.IsZero() {
			v += "-" + mtime.UTC().Format("20060102T150405")
		}
	}
	return v
}

// Protocol is bumped on breaking API changes.
const Protocol int32 = 1

const (
	InfoFile   = "backend.json"
	SocketFile = "ketui.sock"
	LockFile   = "backend.lock"
)

// ErrLocked means another Backend holds the lock (ketui serve exits with code 3).
var ErrLocked = errors.New("another ketui backend is running")

// Info is the content of backend.json.
type Info struct {
	PID     int       `json:"pid"`
	Port    int       `json:"port"`
	Token   string    `json:"token"`
	Version string    `json:"version"`
	Started time.Time `json:"started"`
	// Kubeconfig is the Backend's kube.Sources.Key; KubeconfigDesc the same for humans.
	Kubeconfig     string `json:"kubeconfig,omitempty"`
	KubeconfigDesc string `json:"kubeconfigDesc,omitempty"`
}

// RuntimeDir returns $XDG_RUNTIME_DIR/ketui, falling back to ~/.cache/ketui/run. It is created
// with mode 0700.
func RuntimeDir() (string, error) {
	var dir string
	if x := os.Getenv("XDG_RUNTIME_DIR"); x != "" {
		dir = filepath.Join(x, "ketui")
	} else {
		dir = filepath.Join(CacheDir(), "run")
	}
	// A unix socket path is limited to ~108 bytes (104 on macOS). If the socket would not fit,
	// fall back to a short private directory in the system temp dir.
	if len(filepath.Join(dir, SocketFile)) > maxSocketPath {
		return shortRuntimeDir()
	}
	return dir, ensureDir(dir)
}

const maxSocketPath = 100

// shortRuntimeDir returns /tmp/ketui-<uid>, refusing it if it is a symlink or owned by someone else.
func shortRuntimeDir() (string, error) {
	dir := filepath.Join(os.TempDir(), fmt.Sprintf("ketui-%d", os.Getuid()))
	if err := ensureDir(dir); err != nil {
		return "", err
	}
	fi, err := os.Lstat(dir)
	if err != nil {
		return "", err
	}
	st, ok := fi.Sys().(*syscall.Stat_t)
	if !fi.IsDir() || fi.Mode()&os.ModeSymlink != 0 || (ok && int(st.Uid) != os.Getuid()) {
		return "", fmt.Errorf("runtime dir %s is not a private directory owned by us", dir)
	}
	return dir, nil
}

// CacheDir returns ~/.cache/ketui (honouring $XDG_CACHE_HOME).
func CacheDir() string {
	if x := os.Getenv("XDG_CACHE_HOME"); x != "" {
		return filepath.Join(x, "ketui")
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return filepath.Join(os.TempDir(), "ketui-cache")
	}
	return filepath.Join(home, ".cache", "ketui")
}

func ensureDir(dir string) error {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	return os.Chmod(dir, 0o700)
}

// ReadInfo reads backend.json; it returns (nil, nil) if there is none.
func ReadInfo(dir string) (*Info, error) {
	b, err := os.ReadFile(filepath.Join(dir, InfoFile))
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var in Info
	if err := json.Unmarshal(b, &in); err != nil {
		return nil, err
	}
	return &in, nil
}

// WriteInfo writes backend.json atomically with mode 0600.
func WriteInfo(dir string, in *Info) error {
	b, err := json.Marshal(in)
	if err != nil {
		return err
	}
	return config.WriteFileAtomic(filepath.Join(dir, InfoFile), b, 0o600)
}

// removeInfoIfOurs removes backend.json if it still names pid.
func removeInfoIfOurs(dir string, pid int) {
	if in, err := ReadInfo(dir); err == nil && in != nil && in.PID == pid {
		_ = os.Remove(filepath.Join(dir, InfoFile))
	}
}

// Lock is the Backend's flock on backend.lock.
type Lock struct{ f *os.File }

// AcquireLock takes the flock without blocking; it returns ErrLocked if it is held.
func AcquireLock(dir string) (*Lock, error) {
	f, err := os.OpenFile(filepath.Join(dir, LockFile), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		f.Close()
		if errors.Is(err, syscall.EWOULDBLOCK) {
			return nil, ErrLocked
		}
		return nil, err
	}
	return &Lock{f: f}, nil
}

// Release drops the lock.
func (l *Lock) Release() {
	if l == nil || l.f == nil {
		return
	}
	_ = syscall.Flock(int(l.f.Fd()), syscall.LOCK_UN)
	_ = l.f.Close()
	l.f = nil
}

// LockHeld reports whether some process holds the Backend lock.
func LockHeld(dir string) bool {
	l, err := AcquireLock(dir)
	if errors.Is(err, ErrLocked) {
		return true
	}
	if err == nil {
		l.Release()
	}
	return false
}

// processAlive reports whether a pid exists (signal 0).
func processAlive(pid int) bool {
	if pid <= 0 {
		return false
	}
	err := syscall.Kill(pid, 0)
	return err == nil || errors.Is(err, syscall.EPERM)
}
