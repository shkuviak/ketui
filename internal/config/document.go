package config

import (
	"bytes"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"sync"
)

// ErrFileBroken refuses a change to a file whose content is invalid: saving would lose what the user
// wrote in it.
var ErrFileBroken = errors.New("can't save while the file is invalid")

// format is how the content of a file becomes a value and back. parse gets nil for a missing file, which
// must be valid (the defaults).
type format[T any] struct {
	parse  func(data []byte) (T, error)
	encode func(T) ([]byte, error) // nil = the Backend never writes the file
}

// document is one of the user's files, edited by hand and by the Backend. It holds the last valid value,
// and why the content on disk is refused, if it is.
type document[T any] struct {
	path   string
	format format[T]

	fileMu sync.Mutex // one read or write of the file at a time; guards seen
	seen   []byte     // the last content read or written, valid or not

	mu    sync.RWMutex // guards value and err
	value T
	err   error
}

// newDocument starts with the value of a missing file.
func newDocument[T any](path string, f format[T]) *document[T] {
	d := &document[T]{path: path, format: f}
	v, err := f.parse(nil)
	if err != nil {
		panic(fmt.Sprintf("%s: invalid defaults: %v", d.name(), err))
	}
	d.value = v
	return d
}

func (d *document[T]) name() string { return filepath.Base(d.path) }

// get returns the last valid value. It is shared: callers must not modify it.
func (d *document[T]) get() T {
	d.mu.RLock()
	defer d.mu.RUnlock()
	return d.value
}

// problem returns why the content on disk is refused ("" = it is valid).
func (d *document[T]) problem() string {
	d.mu.RLock()
	defer d.mu.RUnlock()
	if d.err == nil {
		return ""
	}
	return d.err.Error()
}

// load reads the file again. An invalid content keeps the value and is the error. changed = the value or
// the problem is new; a content already seen, such as our own write, is not.
func (d *document[T]) load() (changed bool, err error) {
	d.fileMu.Lock()
	defer d.fileMu.Unlock()
	data, v, err := d.read()
	if err != nil {
		changed = d.problem() != err.Error()
		d.seen = data
		d.mu.Lock()
		d.err = err
		d.mu.Unlock()
		return changed, err
	}
	if bytes.Equal(d.seen, data) && d.problem() == "" {
		return false, nil
	}
	d.accept(data, v)
	return true, nil
}

// change edits the content on disk, not the value in memory, and writes it. A broken file is
// ErrFileBroken and stays as it is.
func (d *document[T]) change(edit func(*T) error) error {
	d.fileMu.Lock()
	defer d.fileMu.Unlock()
	_, v, err := d.read()
	if err != nil {
		return fmt.Errorf("%w: %w", ErrFileBroken, err)
	}
	if err := edit(&v); err != nil {
		return err
	}
	_, err = d.write(v)
	return err
}

// replace writes a value whatever the file holds. changed = the content is new.
func (d *document[T]) replace(v T) (changed bool, err error) {
	d.fileMu.Lock()
	defer d.fileMu.Unlock()
	return d.write(v)
}

// read returns the content on disk (nil = no file) and its value. Its errors name the file.
func (d *document[T]) read() (data []byte, v T, err error) {
	data, err = os.ReadFile(d.path)
	if errors.Is(err, fs.ErrNotExist) {
		data, err = nil, nil
	}
	if err == nil {
		v, err = d.format.parse(data)
	}
	if err != nil && !strings.HasPrefix(err.Error(), d.name()+":") {
		err = fmt.Errorf("%s: %w", d.name(), err)
	}
	return data, v, err
}

// write saves a value, then holds what a restart would read.
func (d *document[T]) write(v T) (changed bool, err error) {
	data, err := d.format.encode(v)
	if err != nil {
		return false, err
	}
	if v, err = d.format.parse(data); err != nil {
		return false, err
	}
	if err := WriteFileAtomic(d.path, data, 0o600); err != nil {
		return false, err
	}
	changed = !bytes.Equal(d.seen, data)
	d.accept(data, v)
	return changed, nil
}

func (d *document[T]) accept(data []byte, v T) {
	d.seen = data
	d.mu.Lock()
	d.value, d.err = v, nil
	d.mu.Unlock()
}
