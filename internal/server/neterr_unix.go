//go:build !windows

package server

import (
	"errors"
	"syscall"
)

func isAddrInUse(err error) bool  { return errors.Is(err, syscall.EADDRINUSE) }
func isAddrDenied(err error) bool { return errors.Is(err, syscall.EACCES) }
