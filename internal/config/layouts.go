package config

import (
	"errors"
	"fmt"
	"io/fs"
	"os"

	"google.golang.org/protobuf/proto"

	ketuiv1 "ketui/gen/ketui/v1"
)

// Errors of SaveLayoutPreset / DeleteLayoutPreset besides *ValidationError.
var (
	ErrPresetExists      = errors.New("already exists")
	ErrPresetNotFound    = errors.New("not found")
	ErrBuiltinPreset     = errors.New("is built-in and can't be deleted")
	ErrLayoutsFileBroken = errors.New("can't save while the file is invalid")
)

func layoutKey(k *ketuiv1.KindRef) string {
	return k.GetGroup() + "/" + k.GetKind()
}

// mergeLayout builds the served Layout of one kind: built-in presets first in their order, a
// user preset with a built-in's name replacing it (overridden), then the other user presets in
// file order. Presets are deep copies with drives_next derived.
func mergeLayout(kind *ketuiv1.KindRef, builtin, user []*ketuiv1.LayoutPreset) *ketuiv1.Layout {
	out := &ketuiv1.Layout{Kind: proto.Clone(kind).(*ketuiv1.KindRef), Builtin: len(user) == 0}
	userByName := map[string]*ketuiv1.LayoutPreset{}
	for _, p := range user {
		userByName[p.GetName()] = p
	}
	isBuiltin := map[string]bool{}
	add := func(p *ketuiv1.LayoutPreset, builtin, overridden bool) {
		c := proto.Clone(p).(*ketuiv1.LayoutPreset)
		c.Builtin, c.Overridden = builtin, overridden
		deriveDrivesNext(c)
		out.Presets = append(out.Presets, c)
	}
	for _, b := range builtin {
		isBuiltin[b.GetName()] = true
		if u, ok := userByName[b.GetName()]; ok {
			add(u, false, true)
		} else {
			add(b, true, false)
		}
	}
	for _, u := range user {
		if !isBuiltin[u.GetName()] {
			add(u, false, false)
		}
	}
	return out
}

// mergeLayouts returns the built-in Layouts with the user's presets applied (technical-specs
// §5.1): built-in kinds in table order, then kinds only the user has, in file order.
func mergeLayouts(builtin, user []*userLayout) []*ketuiv1.Layout {
	userBy := map[string]*userLayout{}
	for _, u := range user {
		userBy[layoutKey(u.kind)] = u
	}
	out := make([]*ketuiv1.Layout, 0, len(builtin)+len(user))
	seen := map[string]bool{}
	for _, b := range builtin {
		k := layoutKey(b.kind)
		seen[k] = true
		var up []*ketuiv1.LayoutPreset
		if u := userBy[k]; u != nil {
			up = u.presets
		}
		out = append(out, mergeLayout(b.kind, b.presets, up))
	}
	for _, u := range user {
		if !seen[layoutKey(u.kind)] && len(u.presets) > 0 {
			out = append(out, mergeLayout(u.kind, nil, u.presets))
		}
	}
	return out
}

func builtinFor(kind *ketuiv1.KindRef) []*ketuiv1.LayoutPreset {
	k := layoutKey(kind)
	for _, b := range builtinPresets() {
		if layoutKey(b.kind) == k {
			return b.presets
		}
	}
	return nil
}

// layoutFor returns the merged Layout of one kind from a doc, as GetLayouts serves it (a kind
// with no presets left has an empty list).
func layoutFor(doc *layoutsDoc, kind *ketuiv1.KindRef) *ketuiv1.Layout {
	k := layoutKey(kind)
	for _, l := range mergeLayouts(builtinPresets(), doc.user) {
		if layoutKey(l.GetKind()) == k {
			return l
		}
	}
	return &ketuiv1.Layout{Kind: &ketuiv1.KindRef{Group: kind.GetGroup(), Version: kind.GetVersion(), Kind: kind.GetKind()}}
}

// readLayoutsDoc parses the file currently on disk. Called with writeMu held.
func (s *Store) readLayoutsDoc() (*layoutsDoc, error) {
	data, err := os.ReadFile(s.Path(LayoutsFile))
	if errors.Is(err, fs.ErrNotExist) {
		data, err = nil, nil
	}
	if err != nil {
		return nil, err
	}
	doc, err := parseLayouts(data, s.relations)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrLayoutsFileBroken, err)
	}
	return doc, nil
}

// commitLayouts writes doc to layouts.yaml (atomically, without triggering the watcher's
// reload), applies it and notifies TopicLayouts subscribers.
func (s *Store) commitLayouts(doc *layoutsDoc) error {
	data, err := encodeLayouts(doc)
	if err != nil {
		return err
	}
	if err := s.write(LayoutsFile, data, 0o600); err != nil {
		return err
	}
	s.mu.Lock()
	s.layouts = mergeLayouts(builtinPresets(), doc.user)
	s.layoutErr = ""
	s.mu.Unlock()
	s.notify(TopicLayouts)
	return nil
}

// SaveLayoutPreset stores a preset for a kind (nil or empty kind = the default Layout) in
// layouts.yaml: it replaces the user preset with the same name (overriding a built-in of that
// name) or is appended. With create, a name already in use (built-in or user) is
// ErrPresetExists. An invalid preset is a *ValidationError. It returns the kind's merged Layout.
func (s *Store) SaveLayoutPreset(kind *ketuiv1.KindRef, preset *ketuiv1.LayoutPreset, create bool) (*ketuiv1.Layout, error) {
	if kind == nil {
		kind = &ketuiv1.KindRef{}
	}
	kind = &ketuiv1.KindRef{Group: kind.GetGroup(), Version: kind.GetVersion(), Kind: kind.GetKind()}
	p := proto.Clone(preset).(*ketuiv1.LayoutPreset)
	if err := checkPreset(p, s.relations); err != nil {
		return nil, invalidf("%s preset %q: %v", KindLabel(kind), p.GetName(), err)
	}
	normalizePreset(p)

	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	doc, err := s.readLayoutsDoc()
	if err != nil {
		return nil, err
	}
	if create {
		for _, ex := range layoutFor(doc, kind).GetPresets() {
			if ex.GetName() == p.GetName() {
				return nil, fmt.Errorf("%s preset %q: %w", KindLabel(kind), p.GetName(), ErrPresetExists)
			}
		}
	}
	_, u := doc.find(kind)
	if u == nil {
		u = &userLayout{kind: kind}
		doc.user = append(doc.user, u)
	}
	replaced := false
	for i, ex := range u.presets {
		if ex.GetName() == p.GetName() {
			u.presets[i], replaced = p, true
			break
		}
	}
	if !replaced {
		u.presets = append(u.presets, p)
	}
	if err := s.commitLayouts(doc); err != nil {
		return nil, err
	}
	return layoutFor(doc, kind), nil
}

// DeleteLayoutPreset removes a user preset; for an overridden built-in that brings the built-in
// back. A built-in that isn't overridden is ErrBuiltinPreset; an unknown name ErrPresetNotFound.
// It returns the kind's merged Layout (with no presets if the kind has none left).
func (s *Store) DeleteLayoutPreset(kind *ketuiv1.KindRef, name string) (*ketuiv1.Layout, error) {
	if kind == nil {
		kind = &ketuiv1.KindRef{}
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	doc, err := s.readLayoutsDoc()
	if err != nil {
		return nil, err
	}
	i, u := doc.find(kind)
	idx := -1
	if u != nil {
		for j, p := range u.presets {
			if p.GetName() == name {
				idx = j
			}
		}
	}
	if idx < 0 {
		for _, b := range builtinFor(kind) {
			if b.GetName() == name {
				return nil, fmt.Errorf("%s preset %q: %w", KindLabel(kind), name, ErrBuiltinPreset)
			}
		}
		return nil, fmt.Errorf("%s preset %q: %w", KindLabel(kind), name, ErrPresetNotFound)
	}
	u.presets = append(u.presets[:idx], u.presets[idx+1:]...)
	if len(u.presets) == 0 {
		doc.user = append(doc.user[:i], doc.user[i+1:]...)
	}
	if err := s.commitLayouts(doc); err != nil {
		return nil, err
	}
	return layoutFor(doc, kind), nil
}
