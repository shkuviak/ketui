// Package config owns the user's files in $XDG_CONFIG_HOME/ketui: config.yaml (protection,
// idle timeout), layouts.yaml (Layout presets) and state.json (the Frontend's UI state).
// Files are written atomically and reloaded live with fsnotify.
package config

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/fsnotify/fsnotify"
	"google.golang.org/protobuf/proto"
	"sigs.k8s.io/yaml"

	ketuiv1 "ketui/gen/ketui/v1"
)

const (
	ConfigFile   = "config.yaml"
	LayoutsFile  = "layouts.yaml"
	StateFile    = "state.json"
	CommandsFile = "commands.yaml"

	DefaultProtectPattern     = "prod"
	DefaultContextIdleSeconds = 600
)

// Topic says which file a change notification is about. Topics are bit flags.
type Topic int

const (
	TopicConfig Topic = 1 << iota
	TopicLayouts
	TopicState
	TopicCommands
	TopicAll = TopicConfig | TopicLayouts | TopicState | TopicCommands
)

// ContextSettings are the explicit per-Context settings in config.yaml. Each one stands alone:
// setting an accent leaves the protection to protectPattern.
type ContextSettings struct {
	Protected *bool  `json:"protected,omitempty"` // nil: protectPattern decides
	ReadOnly  bool   `json:"readOnly,omitempty"`
	Accent    string `json:"accent,omitempty"` // a colour name of the Frontend's palette
}

// ContextPatch changes some of a Context's settings; nil fields keep their value.
type ContextPatch struct {
	Protected *bool
	ReadOnly  *bool
	Accent    *string
}

// Config is the content of config.yaml.
type Config struct {
	// ProtectPattern is a regex matched against Context names; nil means the default ("prod").
	// An explicit empty string disables pattern-based protection.
	ProtectPattern     *string                    `json:"protectPattern,omitempty"`
	ContextIdleSeconds int                        `json:"contextIdleSeconds,omitempty"`
	Contexts           map[string]ContextSettings `json:"contexts,omitempty"`
}

// Dir returns the config directory: $XDG_CONFIG_HOME/ketui, falling back to ~/.config/ketui.
func Dir() string {
	if x := os.Getenv("XDG_CONFIG_HOME"); x != "" {
		return filepath.Join(x, "ketui")
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return filepath.Join(os.TempDir(), "ketui-config")
	}
	return filepath.Join(home, ".config", "ketui")
}

// Store holds the loaded config, layouts and state. It is safe for concurrent use.
type Store struct {
	dir string
	log *slog.Logger

	mu          sync.RWMutex
	cfg         Config
	protectRe   *regexp.Regexp
	layouts     []*ketuiv1.Layout // merged (built-in + layouts.yaml)
	layoutErr   string            // why layouts.yaml on disk is invalid ("" = valid)
	relations   relationSet       // engine Relation names for Layout validation; nil = any
	uiState     string
	commands    []*Command
	commandsErr string // why commands.yaml on disk is invalid ("" = valid)
	// known holds the last content read from or written to each file, so that our own writes
	// (and no-op touches) don't trigger reloads.
	known map[string][]byte

	writeMu sync.Mutex // serializes writes

	subMu sync.Mutex
	subs  map[chan struct{}]Topic

	watcher *fsnotify.Watcher
}

// Option configures a Store.
type Option func(*Store)

// WithRelations sets the engine's Relation names that relation Pane Views are validated against
// (kube.RelationNames). Without it any non-empty Relation name is accepted.
func WithRelations(names []string) Option {
	return func(s *Store) { s.relations = newRelationSet(names) }
}

// Open loads the files in dir (missing files mean defaults). Invalid files are an error; use
// Watch afterwards for live reload. The directory is created (0700) if it doesn't exist.
func Open(dir string, log *slog.Logger, opts ...Option) (*Store, error) {
	if log == nil {
		log = slog.Default()
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	s := &Store{dir: dir, log: log, known: map[string][]byte{}, subs: map[chan struct{}]Topic{}}
	for _, o := range opts {
		o(s)
	}
	s.setConfig(Config{})
	s.layouts = BuiltinLayouts()
	s.commands, _ = parseCommands(nil, BuiltinCommands())
	var errs []error
	for _, f := range []string{ConfigFile, LayoutsFile, StateFile, CommandsFile} {
		if _, err := s.reload(f); err != nil {
			errs = append(errs, err)
		}
	}
	return s, errors.Join(errs...)
}

// Path returns the absolute path of one of the files.
func (s *Store) Path(name string) string { return filepath.Join(s.dir, name) }

// Config returns a copy of the current config.yaml content.
func (s *Store) Config() Config {
	s.mu.RLock()
	defer s.mu.RUnlock()
	c := s.cfg
	c.Contexts = make(map[string]ContextSettings, len(s.cfg.Contexts))
	for k, v := range s.cfg.Contexts {
		c.Contexts[k] = v
	}
	return c
}

// ContextIdleSeconds returns the configured idle timeout (default 600).
func (s *Store) ContextIdleSeconds() int {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.cfg.ContextIdleSeconds > 0 {
		return s.cfg.ContextIdleSeconds
	}
	return DefaultContextIdleSeconds
}

// Protection returns whether a Context is Protected and/or read-only. An explicit setting
// overrides protectPattern. A read-only Context is always reported as Protected too.
func (s *Store) Protection(contextName string) (protected, readOnly bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	cs := s.cfg.Contexts[contextName]
	switch {
	case cs.ReadOnly:
		return true, true
	case cs.Protected != nil:
		return *cs.Protected, false
	default:
		return s.protectRe != nil && s.protectRe.MatchString(contextName), false
	}
}

// Accent returns the Context's accent colour name, or "" when none is set.
func (s *Store) Accent(contextName string) string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.cfg.Contexts[contextName].Accent
}

// ProtectPattern returns the regex that protects Contexts by name ("" = none).
func (s *Store) ProtectPattern() string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.cfg.protectPattern()
}

// UpdateContext stores a Context's changed settings in config.yaml.
func (s *Store) UpdateContext(contextName string, p ContextPatch) error {
	return s.updateConfig(func(c *Config) {
		cs := c.Contexts[contextName]
		if p.Protected != nil {
			cs.Protected = p.Protected
		}
		if p.ReadOnly != nil {
			cs.ReadOnly = *p.ReadOnly
		}
		if p.Accent != nil {
			cs.Accent = *p.Accent
		}
		if cs == (ContextSettings{}) {
			delete(c.Contexts, contextName)
			return
		}
		c.Contexts[contextName] = cs
	})
}

// SetProtectPattern stores the regex that protects Contexts by name ("" = none). An invalid one
// is an error and changes nothing.
func (s *Store) SetProtectPattern(pattern string) error {
	if _, err := compilePattern(Config{ProtectPattern: &pattern}); err != nil {
		return err
	}
	return s.updateConfig(func(c *Config) { c.ProtectPattern = &pattern })
}

// updateConfig changes config.yaml, applies it and tells the subscribers.
func (s *Store) updateConfig(change func(*Config)) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	c := s.Config()
	change(&c)
	data, err := yaml.Marshal(c)
	if err != nil {
		return err
	}
	if err := s.write(ConfigFile, data, 0o600); err != nil {
		return err
	}
	s.mu.Lock()
	s.setConfigLocked(c)
	s.mu.Unlock()
	s.notify(TopicConfig)
	return nil
}

// Layouts returns the merged Layouts (built-in plus layouts.yaml). The result is a deep copy.
func (s *Store) Layouts() []*ketuiv1.Layout {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]*ketuiv1.Layout, len(s.layouts))
	for i, l := range s.layouts {
		out[i] = proto.Clone(l).(*ketuiv1.Layout)
	}
	return out
}

// LayoutsError returns why layouts.yaml on disk is invalid, or "" when it is valid. While it is
// invalid, Layouts returns the last valid set.
func (s *Store) LayoutsError() string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.layoutErr
}

// Commands returns the custom commands (built-in presets merged with commands.yaml). The
// commands are immutable; the slice is a copy.
func (s *Store) Commands() []*Command {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return append([]*Command(nil), s.commands...)
}

// Command returns one command by id.
func (s *Store) Command(id string) (*Command, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	for _, c := range s.commands {
		if c.ID == id {
			return c, true
		}
	}
	return nil, false
}

// CommandsError returns why commands.yaml on disk is invalid, or "" when it is valid. While it is
// invalid, Commands returns the last valid set.
func (s *Store) CommandsError() string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.commandsErr
}

// UIState returns the Frontend's opaque state string ("" if none saved).
func (s *Store) UIState() string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.uiState
}

type stateFile struct {
	UI string `json:"ui"`
}

// SaveUIState writes state.json atomically.
func (s *Store) SaveUIState(ui string) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	data, err := json.Marshal(stateFile{UI: ui})
	if err != nil {
		return err
	}
	if err := s.write(StateFile, data, 0o600); err != nil {
		return err
	}
	s.mu.Lock()
	changed := s.uiState != ui
	s.uiState = ui
	s.mu.Unlock()
	if changed {
		s.notify(TopicState)
	}
	return nil
}

// Subscribe returns a channel that receives a value whenever one of the topics changes.
// Notifications are coalesced (buffer of 1). The channel is closed when ctx is done.
func (s *Store) Subscribe(ctx context.Context, topics Topic) <-chan struct{} {
	ch := make(chan struct{}, 1)
	s.subMu.Lock()
	s.subs[ch] = topics
	s.subMu.Unlock()
	go func() {
		<-ctx.Done()
		s.subMu.Lock()
		delete(s.subs, ch)
		close(ch)
		s.subMu.Unlock()
	}()
	return ch
}

func (s *Store) notify(t Topic) {
	s.subMu.Lock()
	defer s.subMu.Unlock()
	for ch, topics := range s.subs {
		if topics&t == 0 {
			continue
		}
		select {
		case ch <- struct{}{}:
		default:
		}
	}
}

// Watch starts watching the directory and reloading files as they change, until ctx is done.
func (s *Store) Watch(ctx context.Context) error {
	w, err := fsnotify.NewWatcher()
	if err != nil {
		return err
	}
	if err := w.Add(s.dir); err != nil {
		_ = w.Close()
		return err
	}
	go s.watchLoop(ctx, w)
	return nil
}

func (s *Store) watchLoop(ctx context.Context, w *fsnotify.Watcher) {
	defer w.Close()
	const debounce = 100 * time.Millisecond
	pending := map[string]bool{}
	timer := time.NewTimer(time.Hour)
	timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case ev, ok := <-w.Events:
			if !ok {
				return
			}
			name := filepath.Base(ev.Name)
			switch name {
			case ConfigFile, LayoutsFile, StateFile, CommandsFile:
				pending[name] = true
				timer.Reset(debounce)
			}
		case err, ok := <-w.Errors:
			if !ok {
				return
			}
			s.log.Warn("config watcher error", "err", err)
		case <-timer.C:
			var changed Topic
			for name := range pending {
				t, err := s.reload(name)
				if err != nil {
					s.log.Warn("config reload failed; keeping previous", "file", name, "err", err)
					changed |= t // an invalid layouts.yaml / commands.yaml still notifies, to report its error
					continue
				}
				changed |= t
			}
			pending = map[string]bool{}
			if changed != 0 {
				s.notify(changed)
			}
		}
	}
}

// reload reads one file and applies it. It returns the topic if the content changed.
func (s *Store) reload(name string) (Topic, error) {
	data, err := os.ReadFile(s.Path(name))
	if errors.Is(err, fs.ErrNotExist) {
		data, err = nil, nil
	}
	if err != nil {
		return 0, err
	}
	s.mu.RLock()
	prev, seen := s.known[name]
	s.mu.RUnlock()
	if seen && bytes.Equal(prev, data) {
		return 0, nil
	}
	switch name {
	case ConfigFile:
		var c Config
		if err := yaml.UnmarshalStrict(data, &c); err != nil {
			return 0, fmt.Errorf("%s: %w", name, err)
		}
		re, err := compilePattern(c)
		if err != nil {
			return 0, err
		}
		s.mu.Lock()
		s.cfg, s.protectRe = normalize(c), re
		s.known[name] = data
		s.mu.Unlock()
		return TopicConfig, nil
	case LayoutsFile:
		doc, err := parseLayouts(data, s.relations)
		if err != nil {
			if !strings.HasPrefix(err.Error(), name+":") {
				err = fmt.Errorf("%s: %w", name, err)
			}
			s.mu.Lock()
			changed := s.layoutErr != err.Error()
			s.layoutErr = err.Error()
			s.mu.Unlock()
			if changed {
				return TopicLayouts, err
			}
			return 0, err
		}
		s.mu.Lock()
		s.layoutErr = ""
		s.layouts = mergeLayouts(builtinPresets(), doc.user)
		s.known[name] = data
		s.mu.Unlock()
		return TopicLayouts, nil
	case CommandsFile:
		cmds, err := parseCommands(data, BuiltinCommands())
		if err != nil {
			if !strings.HasPrefix(err.Error(), name+":") {
				err = fmt.Errorf("%s: %w", name, err)
			}
			s.mu.Lock()
			changed := s.commandsErr != err.Error()
			s.commandsErr = err.Error()
			s.mu.Unlock()
			if changed {
				return TopicCommands, err
			}
			return 0, err
		}
		s.mu.Lock()
		s.commandsErr = ""
		s.commands = cmds
		s.known[name] = data
		s.mu.Unlock()
		return TopicCommands, nil
	case StateFile:
		var st stateFile
		if len(bytes.TrimSpace(data)) > 0 {
			if err := json.Unmarshal(data, &st); err != nil {
				return 0, fmt.Errorf("%s: %w", name, err)
			}
		}
		s.mu.Lock()
		s.uiState = st.UI
		s.known[name] = data
		s.mu.Unlock()
		return TopicState, nil
	}
	return 0, nil
}

func (c Config) protectPattern() string {
	if c.ProtectPattern == nil {
		return DefaultProtectPattern
	}
	return *c.ProtectPattern
}

func compilePattern(c Config) (*regexp.Regexp, error) {
	p := c.protectPattern()
	if p == "" {
		return nil, nil
	}
	re, err := regexp.Compile(p)
	if err != nil {
		return nil, fmt.Errorf("%s: protectPattern: %w", ConfigFile, err)
	}
	return re, nil
}

func normalize(c Config) Config {
	if c.Contexts == nil {
		c.Contexts = map[string]ContextSettings{}
	}
	return c
}

func (s *Store) setConfig(c Config) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.setConfigLocked(c)
}

func (s *Store) setConfigLocked(c Config) {
	re, err := compilePattern(c)
	if err != nil {
		re = regexp.MustCompile(DefaultProtectPattern)
	}
	s.cfg, s.protectRe = normalize(c), re
}

// write writes a file atomically (temp file + rename) and records its content as known.
func (s *Store) write(name string, data []byte, perm os.FileMode) error {
	if err := WriteFileAtomic(s.Path(name), data, perm); err != nil {
		return err
	}
	s.mu.Lock()
	s.known[name] = append([]byte(nil), data...)
	s.mu.Unlock()
	return nil
}

// WriteFileAtomic writes data to a temp file in the same directory, fsyncs it and renames it over
// path.
func WriteFileAtomic(path string, data []byte, perm os.FileMode) error {
	dir := filepath.Dir(path)
	f, err := os.CreateTemp(dir, "."+filepath.Base(path)+".tmp-*")
	if err != nil {
		return err
	}
	tmp := f.Name()
	ok := false
	defer func() {
		if !ok {
			_ = os.Remove(tmp)
		}
	}()
	if err := f.Chmod(perm); err != nil {
		f.Close()
		return err
	}
	if _, err := f.Write(data); err != nil {
		f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		return err
	}
	ok = true
	return nil
}
