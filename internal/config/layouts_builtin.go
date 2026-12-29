package config

import (
	ketuiv1 "ketui/gen/ketui/v1"
)

// Builders for the built-in Layout trees. Every Pane's id is its view, or its Relation for a
// relation view; no built-in Pane sets an explicit source (technical-specs §5.1).

func paneNode(p *ketuiv1.LayoutPane) *ketuiv1.LayoutNode {
	return &ketuiv1.LayoutNode{Node: &ketuiv1.LayoutNode_Pane{Pane: p}}
}

func primaryPane() *ketuiv1.LayoutNode {
	return paneNode(&ketuiv1.LayoutPane{Id: "main", View: ViewPrimary})
}

func relPane(relation string) *ketuiv1.LayoutNode {
	return paneNode(&ketuiv1.LayoutPane{Id: relation, View: ViewRelation, Relation: relation})
}

func viewPane(view string) *ketuiv1.LayoutNode {
	return paneNode(&ketuiv1.LayoutPane{Id: view, View: view})
}

func splitNode(dir ketuiv1.SplitDirection, sizes []float64, children ...*ketuiv1.LayoutNode) *ketuiv1.LayoutNode {
	return &ketuiv1.LayoutNode{Node: &ketuiv1.LayoutNode_Split{Split: &ketuiv1.LayoutSplit{Direction: dir, Sizes: sizes, Children: children}}}
}

func row(sizes []float64, children ...*ketuiv1.LayoutNode) *ketuiv1.LayoutNode {
	return splitNode(ketuiv1.SplitDirection_SPLIT_DIRECTION_ROW, sizes, children...)
}

func column(sizes []float64, children ...*ketuiv1.LayoutNode) *ketuiv1.LayoutNode {
	return splitNode(ketuiv1.SplitDirection_SPLIT_DIRECTION_COLUMN, sizes, children...)
}

func preset(name string, root *ketuiv1.LayoutNode) *ketuiv1.LayoutPreset {
	return &ketuiv1.LayoutPreset{Name: name, Root: root, Builtin: true}
}

// builtinPresets returns fresh copies of the built-in presets, per kind, in table order
// (technical-specs §5.1). The Frontend mock reads them from testdata/contract/builtin-layouts.json.
func builtinPresets() []*userLayout {
	podsEvents := func() []*ketuiv1.LayoutPreset {
		return []*ketuiv1.LayoutPreset{
			preset("overview", row([]float64{60, 40}, primaryPane(), column([]float64{55, 45}, relPane("pods"), relPane("events")))),
			preset("debug", row([]float64{45, 55}, primaryPane(), column([]float64{35, 65}, relPane("pods"), viewPane(ViewLogs)))),
		}
	}
	ownedEvents := func() []*ketuiv1.LayoutPreset {
		return []*ketuiv1.LayoutPreset{
			preset("overview", row([]float64{60, 40}, primaryPane(), column([]float64{55, 45}, relPane("owned"), relPane("events")))),
		}
	}
	justPods := func() []*ketuiv1.LayoutPreset {
		return []*ketuiv1.LayoutPreset{preset("overview", row([]float64{60, 40}, primaryPane(), relPane("pods")))}
	}
	routes := func() []*ketuiv1.LayoutPreset {
		return []*ketuiv1.LayoutPreset{
			preset("overview", row([]float64{60, 40}, primaryPane(), column([]float64{40, 25, 35}, relPane("policies"), relPane("backends"), relPane("events")))),
		}
	}
	k := func(group, kind string) *ketuiv1.KindRef { return &ketuiv1.KindRef{Group: group, Kind: kind} }
	return []*userLayout{
		{k("apps", "Deployment"), podsEvents()},
		{k("apps", "StatefulSet"), podsEvents()},
		{k("apps", "DaemonSet"), podsEvents()},
		{k("apps", "ReplicaSet"), podsEvents()},
		{k("", "Pod"), []*ketuiv1.LayoutPreset{
			preset("overview", row([]float64{60, 40}, primaryPane(), column([]float64{50, 50}, viewPane(ViewContainers), relPane("events")))),
			preset("debug", row([]float64{45, 55}, primaryPane(), column([]float64{25, 50, 25}, viewPane(ViewContainers), viewPane(ViewLogs), relPane("events")))),
		}},
		{k("", "Service"), podsEvents()},
		{k("", "Node"), []*ketuiv1.LayoutPreset{
			preset("overview", row([]float64{60, 40}, primaryPane(), column([]float64{55, 45}, relPane("pods"), relPane("events")))),
			preset("debug", row([]float64{45, 55}, primaryPane(), column([]float64{50, 50}, relPane("pods"), viewPane(ViewMetrics)))),
		}},
		{k("", "ConfigMap"), justPods()},
		{k("", "Secret"), justPods()},
		{k("", "PersistentVolumeClaim"), []*ketuiv1.LayoutPreset{
			preset("overview", row([]float64{60, 40}, primaryPane(), column([]float64{50, 50}, relPane("pods"), relPane("pv")))),
		}},
		{k("batch", "Job"), podsEvents()},
		{k("batch", "CronJob"), ownedEvents()},
		{k("autoscaling", "HorizontalPodAutoscaler"), []*ketuiv1.LayoutPreset{
			preset("overview", row([]float64{60, 40}, primaryPane(), column([]float64{35, 65}, relPane("target"), relPane("events")))),
		}},
		{k("gateway.networking.k8s.io", "HTTPRoute"), routes()},
		{k("gateway.networking.k8s.io", "GRPCRoute"), routes()},
		{k("gateway.networking.k8s.io", "TLSRoute"), routes()},
		{k("", ""), ownedEvents()}, // default Layout
	}
}

// BuiltinLayouts returns the built-in Layouts as served when layouts.yaml is empty (derived
// drives_next set). The result is a fresh copy.
func BuiltinLayouts() []*ketuiv1.Layout {
	return mergeLayouts(builtinPresets(), nil)
}
