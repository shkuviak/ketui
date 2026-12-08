package config

import (
	"fmt"
	"regexp"
	"strings"

	ketuiv1 "ketui/gen/ketui/v1"
)

// Pane Views (technical-specs §5.1).
const (
	ViewPrimary    = "primary"
	ViewRelation   = "relation"
	ViewContainers = "containers"
	ViewLogs       = "logs"
	ViewYAML       = "yaml"
	ViewDescribe   = "describe"
	ViewGraph      = "graph"
	ViewMetrics    = "metrics"
)

// MaxPanes is the most Panes one preset may have.
const MaxPanes = 8

var knownViews = map[string]bool{
	ViewPrimary: true, ViewRelation: true, ViewContainers: true, ViewLogs: true,
	ViewYAML: true, ViewDescribe: true, ViewGraph: true, ViewMetrics: true,
}

// isTableView says whether a view is a table Pane, which Panes after it follow by default.
func isTableView(view string) bool {
	return view == ViewPrimary || view == ViewRelation || view == ViewContainers
}

var presetNameRe = regexp.MustCompile(`^[a-z0-9-]{1,32}$`)

// ValidationError is an invalid Layout: a readable message naming the kind, preset and path,
// e.g. `apps/Deployment preset "debug": pane "logs": unknown source "pod"`.
type ValidationError struct{ Msg string }

func (e *ValidationError) Error() string { return e.Msg }

func invalidf(format string, args ...any) error {
	return &ValidationError{Msg: fmt.Sprintf(format, args...)}
}

// KindLabel names a kind in messages: "apps/Deployment", "v1/Pod", or "default" for the empty
// kind.
func KindLabel(k *ketuiv1.KindRef) string {
	switch {
	case k.GetKind() == "":
		return "default"
	case k.GetGroup() == "":
		return "v1/" + k.GetKind()
	}
	return k.GetGroup() + "/" + k.GetKind()
}

// relationSet holds the engine's Relation names. A nil set accepts any non-empty name.
type relationSet map[string]bool

func newRelationSet(names []string) relationSet {
	if names == nil {
		return nil
	}
	s := relationSet{}
	for _, n := range names {
		s[n] = true
	}
	return s
}

func (r relationSet) known(name string) bool { return r == nil || r[name] }

// flatPane is one Pane in depth-first order with its tree path.
type flatPane struct {
	pane *ketuiv1.LayoutPane
	path string
}

// label names a Pane in messages: by id if it has one, else by its path.
func (f flatPane) label() string {
	if f.pane.GetId() != "" {
		return fmt.Sprintf("pane %q", f.pane.GetId())
	}
	return "pane at " + f.path
}

// walk lists the Panes of a tree in depth-first order. It also checks the splits.
func walk(n *ketuiv1.LayoutNode, path string, out *[]flatPane) error {
	switch v := n.GetNode().(type) {
	case *ketuiv1.LayoutNode_Pane:
		if v.Pane == nil {
			return fmt.Errorf("%s: empty node", path)
		}
		*out = append(*out, flatPane{pane: v.Pane, path: path})
		return nil
	case *ketuiv1.LayoutNode_Split:
		sp := v.Split
		if sp == nil {
			return fmt.Errorf("%s: empty node", path)
		}
		switch sp.GetDirection() {
		case ketuiv1.SplitDirection_SPLIT_DIRECTION_ROW, ketuiv1.SplitDirection_SPLIT_DIRECTION_COLUMN:
		default:
			return fmt.Errorf("split at %s: direction must be row or column", path)
		}
		if len(sp.GetChildren()) < 2 {
			return fmt.Errorf("split at %s: needs at least 2 children, has %d", path, len(sp.GetChildren()))
		}
		if len(sp.GetSizes()) != len(sp.GetChildren()) {
			return fmt.Errorf("split at %s: %d sizes for %d children", path, len(sp.GetSizes()), len(sp.GetChildren()))
		}
		for i, s := range sp.GetSizes() {
			if !(s > 0) {
				return fmt.Errorf("split at %s: sizes[%d] is %v, must be > 0", path, i, s)
			}
		}
		for i, c := range sp.GetChildren() {
			if err := walk(c, fmt.Sprintf("%s.children[%d]", path, i), out); err != nil {
				return err
			}
		}
		return nil
	}
	return fmt.Errorf("%s: empty node", path)
}

// flatten returns the Panes of a preset in depth-first order (nil root = no Panes).
func flatten(p *ketuiv1.LayoutPreset) ([]flatPane, error) {
	var out []flatPane
	if p.GetRoot() == nil {
		return nil, fmt.Errorf("missing root")
	}
	err := walk(p.GetRoot(), "root", &out)
	return out, err
}

// assignIDs gives Panes without an id the first free id of p1, p2… in depth-first order.
// Only load does this; Save requires ids.
func assignIDs(p *ketuiv1.LayoutPreset) {
	var panes []flatPane
	if p.GetRoot() == nil || walk(p.GetRoot(), "root", &panes) != nil {
		// Collect what we can; validation reports the structural error.
		panes = nil
		collectPanes(p.GetRoot(), &panes)
	}
	taken := map[string]bool{}
	for _, f := range panes {
		taken[f.pane.GetId()] = true
	}
	n := 0
	for _, f := range panes {
		if f.pane.GetId() != "" {
			continue
		}
		for {
			n++
			id := fmt.Sprintf("p%d", n)
			if !taken[id] {
				f.pane.Id = id
				taken[id] = true
				break
			}
		}
	}
}

func collectPanes(n *ketuiv1.LayoutNode, out *[]flatPane) {
	if n == nil {
		return
	}
	if p := n.GetPane(); p != nil {
		*out = append(*out, flatPane{pane: p})
	}
	for _, c := range n.GetSplit().GetChildren() {
		collectPanes(c, out)
	}
}

// resolveSources returns each Pane's effective source id ("" for the Primary Pane): its
// `source`, or the nearest table Pane before it in depth-first order, else the Primary Pane.
// The Panes must be valid ids with exactly one primary.
func resolveSources(panes []flatPane) map[string]string {
	primary := ""
	for _, f := range panes {
		if f.pane.GetView() == ViewPrimary {
			primary = f.pane.GetId()
		}
	}
	out := make(map[string]string, len(panes))
	lastTable := ""
	for _, f := range panes {
		p := f.pane
		switch {
		case p.GetView() == ViewPrimary:
			out[p.GetId()] = ""
		case p.GetSource() != "":
			out[p.GetId()] = p.GetSource()
		case lastTable != "":
			out[p.GetId()] = lastTable
		default:
			out[p.GetId()] = primary
		}
		if isTableView(p.GetView()) {
			lastTable = p.GetId()
		}
	}
	return out
}

// checkPreset validates one preset (technical-specs §5.1) and returns the message without the
// kind/preset prefix.
func checkPreset(p *ketuiv1.LayoutPreset, rels relationSet) error {
	if !presetNameRe.MatchString(p.GetName()) {
		return fmt.Errorf("name must match [a-z0-9-]{1,32}")
	}
	panes, err := flatten(p)
	if err != nil {
		return err
	}
	if len(panes) > MaxPanes {
		return fmt.Errorf("%d panes, at most %d allowed", len(panes), MaxPanes)
	}
	ids := map[string]bool{}
	primaries := 0
	for _, f := range panes {
		pn := f.pane
		if pn.GetId() == "" {
			return fmt.Errorf("%s: id is empty", f.label())
		}
		if ids[pn.GetId()] {
			return fmt.Errorf("%s: duplicate id", f.label())
		}
		ids[pn.GetId()] = true
		switch {
		case pn.GetView() == "":
			return fmt.Errorf("%s: view is required", f.label())
		case !knownViews[pn.GetView()]:
			return fmt.Errorf("%s: unknown view %q", f.label(), pn.GetView())
		case pn.GetView() == ViewPrimary:
			primaries++
			if pn.GetSource() != "" {
				return fmt.Errorf("%s: the primary pane can't have a source", f.label())
			}
		case pn.GetView() == ViewRelation:
			if pn.GetRelation() == "" {
				return fmt.Errorf("%s: relation view needs a relation", f.label())
			}
			if !rels.known(pn.GetRelation()) {
				return fmt.Errorf("%s: unknown relation %q", f.label(), pn.GetRelation())
			}
		}
	}
	if primaries != 1 {
		return fmt.Errorf("%d primary panes, want exactly one", primaries)
	}
	for _, f := range panes {
		src := f.pane.GetSource()
		if src == "" {
			continue
		}
		if src == f.pane.GetId() {
			return fmt.Errorf("%s: source is itself", f.label())
		}
		if !ids[src] {
			return fmt.Errorf("%s: unknown source %q", f.label(), src)
		}
	}
	srcs := resolveSources(panes)
	for _, f := range panes {
		chain := []string{f.pane.GetId()}
		seen := map[string]bool{f.pane.GetId(): true}
		for cur := srcs[f.pane.GetId()]; cur != ""; cur = srcs[cur] {
			chain = append(chain, cur)
			if seen[cur] {
				return fmt.Errorf("%s: sources form a cycle (%s)", f.label(), strings.Join(chain, " -> "))
			}
			seen[cur] = true
		}
	}
	return nil
}

// normalizePreset scales every split's sizes to sum to 100 and clears the derived and
// merge-only fields (drives_next, builtin, overridden). The preset must be valid.
func normalizePreset(p *ketuiv1.LayoutPreset) {
	p.Builtin, p.Overridden = false, false
	var norm func(n *ketuiv1.LayoutNode)
	norm = func(n *ketuiv1.LayoutNode) {
		if pn := n.GetPane(); pn != nil {
			pn.DrivesNext = false
			return
		}
		sp := n.GetSplit()
		if sp == nil {
			return
		}
		sum := 0.0
		for _, s := range sp.Sizes {
			sum += s
		}
		if sum > 0 && sum != 100 {
			for i := range sp.Sizes {
				sp.Sizes[i] = sp.Sizes[i] * 100 / sum
			}
		}
		for _, c := range sp.Children {
			norm(c)
		}
	}
	norm(p.GetRoot())
}

// deriveDrivesNext sets drives_next on every Pane that is some other Pane's effective source.
func deriveDrivesNext(p *ketuiv1.LayoutPreset) {
	panes, err := flatten(p)
	if err != nil {
		return
	}
	drivers := map[string]bool{}
	for _, src := range resolveSources(panes) {
		if src != "" {
			drivers[src] = true
		}
	}
	for _, f := range panes {
		f.pane.DrivesNext = drivers[f.pane.GetId()]
	}
}

// validatePresets validates the presets of one kind: each preset, and unique names. Errors are
// *ValidationError with the kind and preset in the message.
func validatePresets(kind *ketuiv1.KindRef, presets []*ketuiv1.LayoutPreset, rels relationSet) error {
	names := map[string]bool{}
	for _, p := range presets {
		if err := checkPreset(p, rels); err != nil {
			return invalidf("%s preset %q: %v", KindLabel(kind), p.GetName(), err)
		}
		if names[p.GetName()] {
			return invalidf("%s preset %q: duplicate preset name", KindLabel(kind), p.GetName())
		}
		names[p.GetName()] = true
	}
	return nil
}
