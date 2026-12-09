//go:build windows

package server

import (
	"errors"

	"golang.org/x/sys/windows"
)

// Winsock reports its own error codes, not the POSIX ones.
func isAddrInUse(err error) bool { return errors.Is(err, windows.WSAEADDRINUSE) }
func isAddrDenied(err error) bool {
	return errors.Is(err, windows.WSAEACCES) || errors.Is(err, windows.ERROR_ACCESS_DENIED)
}
