package config

import (
	"bytes"
	"encoding/json"
	"fmt"

	"sigs.k8s.io/yaml"

	ketuiv1 "ketui/gen/ketui/v1"
)

// layouts.yaml on disk (technical-specs §5.1). Version 2 has `presets`; v1 files (no version)
// have `panes` lists and are converted on load. Saving always writes v2.

const layoutsVersion = 2

type fileKind struct {
	Group   string `json:"group,omitempty"`
	Version string `json:"version,omitempty"`
	Kind    string `json:"kind,omitempty"`
}

type fileLayout struct {
	Kind    fileKind     `json:"kind"`
	Presets []filePreset `json:"presets,omitempty"`
	Panes   []fileV1Pane `json:"panes,omitempty"` // v1 only
}

type filePreset struct {
	Name string    `json:"name"`
	Root *fileNode `json:"root,omitempty"`
}

type fileNode struct {
	Split    string      `json:"split,omitempty"` // row | column
	Sizes    []float64   `json:"sizes,omitempty"`
	Children []*fileNode `json:"children,omitempty"`
	Pane     *filePane   `json:"pane,omitempty"`
}

type fileSort struct {
	Column string `json:"column"`
	Desc   bool   `json:"desc,omitempty"`
}

type filePane struct {
	ID       string    `json:"id,omitempty"`
	View     string    `json:"view,omitempty"`
	Relation string    `json:"relation,omitempty"`
	Title    string    `json:"title,omitempty"`
	Source   string    `json:"source,omitempty"`
	Columns  []string  `json:"columns,omitempty"`
	Sort     *fileSort `json:"sort,omitempty"`
	Filter   string    `json:"filter,omitempty"`
	// Derived in the API; accepted and ignored when read.
	DrivesNext  *bool `json:"drivesNext,omitempty"`
	DrivesNext2 *bool `json:"drives_next,omitempty"`
}

type fileV1Pane struct {
	Relation   string `json:"relation"`
	Title      string `json:"title,omitempty"`
	DrivesNext *bool  `json:"drivesNext,omitempty"`
}

// userLayout is the user's presets for one kind, valid and normalised, in file order.
type userLayout struct {
	kind    *ketuiv1.KindRef
	presets []*ketuiv1.LayoutPreset
}

// layoutsDoc is a parsed layouts.yaml: the user Layouts plus the top-level keys KETUI doesn't
// know, kept verbatim (as JSON) for writing back.
type layoutsDoc struct {
	user  []*userLayout
	extra map[string]json.RawMessage
}

func (d *layoutsDoc) find(kind *ketuiv1.KindRef) (int, *userLayout) {
	k := layoutKey(kind)
	for i, l := range d.user {
		if layoutKey(l.kind) == k {
			return i, l
		}
	}
	return -1, nil
}

// parseLayouts parses layouts.yaml content: v2 or v1, ids assigned, validated, normalised.
func parseLayouts(data []byte, rels relationSet) (*layoutsDoc, error) {
	doc, err := decodeLayouts(data, rels)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", LayoutsFile, err)
	}
	return doc, nil
}

func decodeLayouts(data []byte, rels relationSet) (*layoutsDoc, error) {
	doc := &layoutsDoc{extra: map[string]json.RawMessage{}}
	if len(bytes.TrimSpace(data)) == 0 {
		return doc, nil
	}
	var top map[string]json.RawMessage
	if err := yaml.Unmarshal(data, &top); err != nil {
		return nil, err
	}
	version := 0
	if raw, ok := top["version"]; ok {
		if err := json.Unmarshal(raw, &version); err != nil {
			return nil, fmt.Errorf("version: %w", err)
		}
		if version != 1 && version != layoutsVersion {
			return nil, fmt.Errorf("unsupported version %d", version)
		}
	}
	var layouts []fileLayout
	if raw, ok := top["layouts"]; ok {
		dec := json.NewDecoder(bytes.NewReader(raw))
		dec.DisallowUnknownFields()
		if err := dec.Decode(&layouts); err != nil {
			return nil, fmt.Errorf("layouts: %w", err)
		}
	}
	for k, v := range top {
		if k != "version" && k != "layouts" {
			doc.extra[k] = v
		}
	}
	for i, fl := range layouts {
		kind := &ketuiv1.KindRef{Group: fl.Kind.Group, Version: fl.Kind.Version, Kind: fl.Kind.Kind}
		var presets []*ketuiv1.LayoutPreset
		if version == layoutsVersion {
			if fl.Panes != nil {
				return nil, fmt.Errorf("layouts[%d] (%s): panes is the v1 format; use presets", i, KindLabel(kind))
			}
			for _, fp := range fl.Presets {
				p, err := presetFromFile(fp)
				if err != nil {
					return nil, invalidf("%s preset %q: %v", KindLabel(kind), fp.Name, err)
				}
				presets = append(presets, p)
			}
		} else {
			if fl.Presets != nil {
				return nil, fmt.Errorf("layouts[%d] (%s): presets need version: 2", i, KindLabel(kind))
			}
			p, err := presetFromV1(fl.Panes)
			if err != nil {
				return nil, fmt.Errorf("layouts[%d] (%s): %w", i, KindLabel(kind), err)
			}
			presets = []*ketuiv1.LayoutPreset{p}
		}
		for _, p := range presets {
			assignIDs(p)
		}
		// Several entries for the same kind are joined in file order.
		if _, l := doc.find(kind); l != nil {
			l.presets = append(l.presets, presets...)
		} else {
			doc.user = append(doc.user, &userLayout{kind: kind, presets: presets})
		}
	}
	for _, l := range doc.user {
		if err := validatePresets(l.kind, l.presets, rels); err != nil {
			return nil, err
		}
		for _, p := range l.presets {
			normalizePreset(p)
		}
	}
	return doc, nil
}

func presetFromFile(fp filePreset) (*ketuiv1.LayoutPreset, error) {
	p := &ketuiv1.LayoutPreset{Name: fp.Name}
	if fp.Root == nil {
		return nil, fmt.Errorf("missing root")
	}
	root, err := nodeFromFile(fp.Root, "root")
	if err != nil {
		return nil, err
	}
	p.Root = root
	return p, nil
}

func nodeFromFile(n *fileNode, path string) (*ketuiv1.LayoutNode, error) {
	if n == nil {
		return nil, fmt.Errorf("%s: empty node", path)
	}
	isSplit := n.Split != "" || n.Sizes != nil || n.Children != nil
	switch {
	case isSplit && n.Pane != nil:
		return nil, fmt.Errorf("%s: a node is either a split or a pane, not both", path)
	case n.Pane != nil:
		fp := n.Pane
		pn := &ketuiv1.LayoutPane{
			Id: fp.ID, View: fp.View, Relation: fp.Relation, Title: fp.Title, Source: fp.Source,
			Columns: fp.Columns, Filter: fp.Filter,
		}
		if fp.Sort != nil {
			pn.Sort = &ketuiv1.LayoutSort{Column: fp.Sort.Column, Desc: fp.Sort.Desc}
		}
		return paneNode(pn), nil
	case isSplit:
		var dir ketuiv1.SplitDirection
		switch n.Split {
		case "row":
			dir = ketuiv1.SplitDirection_SPLIT_DIRECTION_ROW
		case "column":
			dir = ketuiv1.SplitDirection_SPLIT_DIRECTION_COLUMN
		default:
			return nil, fmt.Errorf("split at %s: split must be row or column, got %q", path, n.Split)
		}
		sp := &ketuiv1.LayoutSplit{Direction: dir, Sizes: append([]float64(nil), n.Sizes...)}
		for i, c := range n.Children {
			cn, err := nodeFromFile(c, fmt.Sprintf("%s.children[%d]", path, i))
			if err != nil {
				return nil, err
			}
			sp.Children = append(sp.Children, cn)
		}
		return &ketuiv1.LayoutNode{Node: &ketuiv1.LayoutNode_Split{Split: sp}}, nil
	}
	return nil, fmt.Errorf("%s: empty node", path)
}

// presetFromV1 converts a v1 `panes` list to the preset "default": the Primary Pane on the left
// (60%) and a column of the v1 panes (equal sizes) on the right. A pane's source is the nearest
// earlier pane with drivesNext (explicit, else by its Relation), else the Primary Pane.
func presetFromV1(panes []fileV1Pane) (*ketuiv1.LayoutPreset, error) {
	p := &ketuiv1.LayoutPreset{Name: "default"}
	primary := primaryPane()
	if len(panes) == 0 {
		p.Root = primary
		return p, nil
	}
	used := map[string]int{"main": 1}
	driver := "main"
	var nodes []*ketuiv1.LayoutNode
	for j, vp := range panes {
		if vp.Relation == "" {
			return nil, fmt.Errorf("panes[%d]: relation is required", j)
		}
		id := vp.Relation
		if used[id]++; used[id] > 1 {
			id = fmt.Sprintf("%s-%d", vp.Relation, used[id])
		}
		nodes = append(nodes, paneNode(&ketuiv1.LayoutPane{
			Id: id, View: ViewRelation, Relation: vp.Relation, Title: vp.Title, Source: driver,
		}))
		drives := DrivesNextDefault(vp.Relation)
		if vp.DrivesNext != nil {
			drives = *vp.DrivesNext
		}
		if drives {
			driver = id
		}
	}
	right := nodes[0]
	if len(nodes) > 1 {
		sizes := make([]float64, len(nodes))
		for i := range sizes {
			sizes[i] = 100 / float64(len(nodes))
		}
		right = column(sizes, nodes...)
	}
	p.Root = row([]float64{60, 40}, primary, right)
	return p, nil
}

// DrivesNextDefault is the v1 rule for a pane without `drivesNext`: true for Relations whose
// rows are resources with useful Relations of their own, false for leaves (events, pv, node).
func DrivesNextDefault(relation string) bool {
	switch relation {
	case "pods", "owned", "services", "configmaps", "secrets", "pvcs":
		return true
	}
	return false
}

// encodeLayouts writes a layoutsDoc as v2 YAML, keeping the unknown top-level keys.
func encodeLayouts(doc *layoutsDoc) ([]byte, error) {
	top := make(map[string]any, len(doc.extra)+1)
	for k, v := range doc.extra {
		top[k] = v
	}
	layouts := make([]fileLayout, 0, len(doc.user))
	for _, l := range doc.user {
		fl := fileLayout{Kind: fileKind{Group: l.kind.GetGroup(), Version: l.kind.GetVersion(), Kind: l.kind.GetKind()}}
		for _, p := range l.presets {
			fl.Presets = append(fl.Presets, filePreset{Name: p.GetName(), Root: nodeToFile(p.GetRoot())})
		}
		layouts = append(layouts, fl)
	}
	top["layouts"] = layouts
	body, err := yaml.Marshal(top)
	if err != nil {
		return nil, err
	}
	return append([]byte(fmt.Sprintf("version: %d\n", layoutsVersion)), body...), nil
}

func nodeToFile(n *ketuiv1.LayoutNode) *fileNode {
	if pn := n.GetPane(); pn != nil {
		fp := &filePane{
			ID: pn.GetId(), View: pn.GetView(), Relation: pn.GetRelation(), Title: pn.GetTitle(),
			Source: pn.GetSource(), Columns: pn.GetColumns(), Filter: pn.GetFilter(),
		}
		if s := pn.GetSort(); s != nil {
			fp.Sort = &fileSort{Column: s.GetColumn(), Desc: s.GetDesc()}
		}
		return &fileNode{Pane: fp}
	}
	sp := n.GetSplit()
	fn := &fileNode{Split: "row", Sizes: sp.GetSizes()}
	if sp.GetDirection() == ketuiv1.SplitDirection_SPLIT_DIRECTION_COLUMN {
		fn.Split = "column"
	}
	for _, c := range sp.GetChildren() {
		fn.Children = append(fn.Children, nodeToFile(c))
	}
	return fn
}
