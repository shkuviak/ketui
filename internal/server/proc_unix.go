//go:build !windows

package server

import (
	"os"
	"os/exec"
	"syscall"
)

// inOwnGroup runs c in its own process group; cancelling it sends SIGTERM to the whole group, so
// what the program started stops too.
func inOwnGroup(c *exec.Cmd) {
	c.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	c.Cancel = func() error { return signalGroup(c.Process, syscall.SIGTERM) }
}

func signalGroup(p *os.Process, sig syscall.Signal) error {
	if p == nil {
		return nil
	}
	if err := syscall.Kill(-p.Pid, sig); err != nil {
		return p.Signal(sig)
	}
	return nil
}
