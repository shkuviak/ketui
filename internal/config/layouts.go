package config

import (
	"fmt"

	"sigs.k8s.io/yaml"

	ketuiv1 "ketui/gen/ketui/v1"
)

// relationTitles are the default pane titles for the known Relation names.
var relationTitles = map[string]string{
	"owner":      "Owner",
	"owned":      "Owned",
	"events":     "Events",
	"pods":       "Pods",
	"node":       "Node",
	"services":   "Services",
	"configmaps": "ConfigMaps",
	"secrets":    "Secrets",
	"pvcs":       "PVCs",
	"pv":         "PV",
}

// RelationTitle returns the default title for a Relation name.
func RelationTitle(relation string) string {
	if t, ok := relationTitles[relation]; ok {
		return t
	}
	return relation
}

// DrivesNextDefault says whether a Linked Pane showing this Relation drives the panes after it
// when layouts.yaml doesn't say (drivesNext): true for Relations whose rows are resources with
// useful Relations of their own, false for leaves (events, pv, node) and anything else.
func DrivesNextDefault(relation string) bool {
	switch relation {
	case "pods", "owned", "services", "configmaps", "secrets", "pvcs":
		return true
	}
	return false
}

// BuiltinLayouts returns a fresh copy of the built-in Layouts (technical-specs §5).
func BuiltinLayouts() []*ketuiv1.Layout {
	type row struct {
		group, kind string
		rels        []string
	}
	rows := []row{
		{"apps", "Deployment", []string{"pods", "events"}},
		{"apps", "StatefulSet", []string{"pods", "events"}},
		{"apps", "DaemonSet", []string{"pods", "events"}},
		{"apps", "ReplicaSet", []string{"pods", "events"}},
		{"", "Pod", []string{"events"}},
		{"", "Service", []string{"pods", "events"}},
		{"", "Node", []string{"pods", "events"}},
		{"", "ConfigMap", []string{"pods"}},
		{"", "Secret", []string{"pods"}},
		{"", "PersistentVolumeClaim", []string{"pods", "pv"}},
		{"batch", "Job", []string{"pods", "events"}},
		{"batch", "CronJob", []string{"owned", "events"}},
		{"", "", []string{"owned", "events"}}, // default Layout
	}
	out := make([]*ketuiv1.Layout, 0, len(rows))
	for _, r := range rows {
		l := &ketuiv1.Layout{Kind: &ketuiv1.KindRef{Group: r.group, Kind: r.kind}, Builtin: true}
		for _, rel := range r.rels {
			l.Panes = append(l.Panes, &ketuiv1.LayoutPane{Relation: rel, Title: RelationTitle(rel), DrivesNext: DrivesNextDefault(rel)})
		}
		out = append(out, l)
	}
	return out
}

type layoutsFile struct {
	Layouts []struct {
		Kind struct {
			Group   string `json:"group"`
			Version string `json:"version"`
			Kind    string `json:"kind"`
		} `json:"kind"`
		Panes []struct {
			Relation   string `json:"relation"`
			Title      string `json:"title"`
			DrivesNext *bool  `json:"drivesNext"`
		} `json:"panes"`
	} `json:"layouts"`
}

// parseLayouts parses layouts.yaml content into user Layouts (Builtin=false).
func parseLayouts(data []byte) ([]*ketuiv1.Layout, error) {
	var f layoutsFile
	if err := yaml.UnmarshalStrict(data, &f); err != nil {
		return nil, fmt.Errorf("layouts.yaml: %w", err)
	}
	out := make([]*ketuiv1.Layout, 0, len(f.Layouts))
	for i, l := range f.Layouts {
		lay := &ketuiv1.Layout{Kind: &ketuiv1.KindRef{Group: l.Kind.Group, Version: l.Kind.Version, Kind: l.Kind.Kind}}
		for j, p := range l.Panes {
			if p.Relation == "" {
				return nil, fmt.Errorf("layouts.yaml: layouts[%d].panes[%d]: relation is required", i, j)
			}
			title := p.Title
			if title == "" {
				title = RelationTitle(p.Relation)
			}
			drives := DrivesNextDefault(p.Relation)
			if p.DrivesNext != nil {
				drives = *p.DrivesNext
			}
			lay.Panes = append(lay.Panes, &ketuiv1.LayoutPane{Relation: p.Relation, Title: title, DrivesNext: drives})
		}
		out = append(out, lay)
	}
	return out, nil
}

func layoutKey(k *ketuiv1.KindRef) string {
	if k == nil {
		return "/"
	}
	return k.GetGroup() + "/" + k.GetKind()
}

// MergeLayouts returns the built-in Layouts with user Layouts applied: a user Layout for the same
// group/kind replaces the built-in one in place; others are appended in file order. A later user
// entry for the same kind wins over an earlier one.
func MergeLayouts(builtin, user []*ketuiv1.Layout) []*ketuiv1.Layout {
	out := make([]*ketuiv1.Layout, 0, len(builtin)+len(user))
	idx := map[string]int{}
	for _, l := range builtin {
		idx[layoutKey(l.Kind)] = len(out)
		out = append(out, l)
	}
	for _, l := range user {
		k := layoutKey(l.Kind)
		if i, ok := idx[k]; ok {
			out[i] = l
			continue
		}
		idx[k] = len(out)
		out = append(out, l)
	}
	return out
}
