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
	"log/slog"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sync"
	"time"

	"github.com/fsnotify/fsnotify"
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

	config   *document[settings]
	layouts  *document[*layoutsDoc]
	commands *document[[]*Command]
	state    *document[stateFile]

	relations relationSet // engine Relation names for Layout validation; nil = any

	subMu sync.Mutex
	subs  map[chan struct{}]Topic
}

// file is a document, whatever its value.
type file interface {
	name() string
	load() (changed bool, err error)
}

// files lists the documents, each with the Topic of its changes.
func (s *Store) files() []struct {
	file
	topic Topic
} {
	return []struct {
		file
		topic Topic
	}{{s.config, TopicConfig}, {s.layouts, TopicLayouts}, {s.state, TopicState}, {s.commands, TopicCommands}}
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
	s := &Store{dir: dir, log: log, subs: map[chan struct{}]Topic{}}
	for _, o := range opts {
		o(s)
	}
	s.config = newDocument(s.Path(ConfigFile), settingsFormat)
	s.layouts = newDocument(s.Path(LayoutsFile), layoutsFormat(s.relations))
	s.commands = newDocument(s.Path(CommandsFile), commandsFormat)
	s.state = newDocument(s.Path(StateFile), stateFormat)
	var errs []error
	for _, f := range s.files() {
		if _, err := f.load(); err != nil {
			errs = append(errs, err)
		}
	}
	return s, errors.Join(errs...)
}

// Path returns the absolute path of one of the files.
func (s *Store) Path(name string) string { return filepath.Join(s.dir, name) }

// Config returns a copy of the last valid config.yaml content.
func (s *Store) Config() Config {
	c := s.config.get().Config
	c.Contexts = maps.Clone(c.Contexts)
	return c
}

// ConfigError returns why config.yaml on disk is invalid, or "" when it is valid. While it is invalid, the
// last valid settings apply: the defaults if there were none since the start.
func (s *Store) ConfigError() string { return s.config.problem() }

// ContextIdleSeconds returns the configured idle timeout (default 600).
func (s *Store) ContextIdleSeconds() int {
	if n := s.config.get().ContextIdleSeconds; n > 0 {
		return n
	}
	return DefaultContextIdleSeconds
}

// Protection returns whether a Context is Protected and/or read-only. An explicit setting
// overrides protectPattern. A read-only Context is always reported as Protected too.
func (s *Store) Protection(contextName string) (protected, readOnly bool) {
	c := s.config.get()
	cs := c.Contexts[contextName]
	switch {
	case cs.ReadOnly:
		return true, true
	case cs.Protected != nil:
		return *cs.Protected, false
	default:
		return c.protectRe != nil && c.protectRe.MatchString(contextName), false
	}
}

// Accent returns the Context's accent colour name, or "" when none is set.
func (s *Store) Accent(contextName string) string {
	return s.config.get().Contexts[contextName].Accent
}

// ProtectPattern returns the regex that protects Contexts by name ("" = none).
func (s *Store) ProtectPattern() string {
	return s.config.get().protectPattern()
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

// updateConfig changes config.yaml and tells the subscribers.
func (s *Store) updateConfig(change func(*Config)) error {
	err := s.config.change(func(c *settings) error {
		change(&c.Config)
		return nil
	})
	if err != nil {
		return err
	}
	s.notify(TopicConfig)
	return nil
}

// Layouts returns the merged Layouts (built-in plus layouts.yaml). The result is a deep copy.
func (s *Store) Layouts() []*ketuiv1.Layout {
	return mergeLayouts(builtinPresets(), s.layouts.get().user)
}

// LayoutsError returns why layouts.yaml on disk is invalid, or "" when it is valid. While it is
// invalid, Layouts returns the last valid set.
func (s *Store) LayoutsError() string { return s.layouts.problem() }

// Commands returns the custom commands (built-in presets merged with commands.yaml). The
// commands are immutable; the slice is a copy.
func (s *Store) Commands() []*Command { return slices.Clone(s.commands.get()) }

// Command returns one command by id.
func (s *Store) Command(id string) (*Command, bool) {
	for _, c := range s.commands.get() {
		if c.ID == id {
			return c, true
		}
	}
	return nil, false
}

// CommandsError returns why commands.yaml on disk is invalid, or "" when it is valid. While it is
// invalid, Commands returns the last valid set.
func (s *Store) CommandsError() string { return s.commands.problem() }

// UIState returns the Frontend's opaque state string ("" if none saved).
func (s *Store) UIState() string { return s.state.get().UI }

// SaveUIState writes state.json. The Frontend owns the content: an unreadable one is replaced.
func (s *Store) SaveUIState(ui string) error {
	changed, err := s.state.replace(stateFile{UI: ui})
	if changed {
		s.notify(TopicState)
	}
	return err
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
			pending[filepath.Base(ev.Name)] = true
			timer.Reset(debounce)
		case err, ok := <-w.Errors:
			if !ok {
				return
			}
			s.log.Warn("config watcher error", "err", err)
		case <-timer.C:
			var topics Topic
			for _, f := range s.files() {
				if !pending[f.name()] {
					continue
				}
				changed, err := f.load()
				if err != nil {
					s.log.Warn("config reload failed; keeping previous", "file", f.name(), "err", err)
				}
				if changed { // also when the file broke, to report its error
					topics |= f.topic
				}
			}
			pending = map[string]bool{}
			if topics != 0 {
				s.notify(topics)
			}
		}
	}
}

// settings is the value of config.yaml: its content, with the pattern compiled.
type settings struct {
	Config
	protectRe *regexp.Regexp
}

var settingsFormat = format[settings]{
	parse: func(data []byte) (settings, error) {
		var c Config
		if err := yaml.UnmarshalStrict(data, &c); err != nil {
			return settings{}, err
		}
		re, err := compilePattern(c)
		if err != nil {
			return settings{}, err
		}
		if c.Contexts == nil {
			c.Contexts = map[string]ContextSettings{}
		}
		return settings{Config: c, protectRe: re}, nil
	},
	encode: func(s settings) ([]byte, error) { return yaml.Marshal(s.Config) },
}

// stateFile is the value of state.json.
type stateFile struct {
	UI string `json:"ui"`
}

var stateFormat = format[stateFile]{
	parse: func(data []byte) (st stateFile, err error) {
		if len(bytes.TrimSpace(data)) > 0 {
			err = json.Unmarshal(data, &st)
		}
		return st, err
	},
	encode: func(st stateFile) ([]byte, error) { return json.Marshal(st) },
}

var commandsFormat = format[[]*Command]{
	parse: func(data []byte) ([]*Command, error) { return parseCommands(data, BuiltinCommands()) },
}

func layoutsFormat(relations relationSet) format[*layoutsDoc] {
	return format[*layoutsDoc]{
		parse:  func(data []byte) (*layoutsDoc, error) { return parseLayouts(data, relations) },
		encode: encodeLayouts,
	}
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
