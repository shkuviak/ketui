package kube

import (
	"reflect"
	"testing"

	ketuiv1 "ketui/gen/ketui/v1"
)

func pruneNode(uid, kind string, owners ...string) *ketuiv1.GraphNode {
	s := &ketuiv1.Summary{Ref: &ketuiv1.ResourceRef{Uid: uid, Name: uid, Kind: &ketuiv1.KindRef{Kind: kind}}}
	for _, o := range owners {
		s.Owners = append(s.Owners, &ketuiv1.OwnerRef{Uid: o, Controller: true})
	}
	return &ketuiv1.GraphNode{Summary: s}
}

func TestPruneRedundantEdges(t *testing.T) {
	g := &ketuiv1.Graph{
		Nodes: []*ketuiv1.GraphNode{
			pruneNode("d", "Deployment"),
			pruneNode("rs", "ReplicaSet", "d"),
			pruneNode("p1", "Pod", "rs"),
			pruneNode("p2", "Pod", "rs"),
			pruneNode("cm", "ConfigMap"),
			pruneNode("sec", "Secret"),
			pruneNode("other", "Pod"), // not owned by d
			pruneNode("cm2", "ConfigMap"),
		},
		Edges: []*ketuiv1.GraphEdge{
			{FromUid: "d", ToUid: "rs", Relation: relOwned},
			{FromUid: "rs", ToUid: "p1", Relation: relOwned},
			{FromUid: "rs", ToUid: "p2", Relation: relOwned},
			{FromUid: "d", ToUid: "p1", Relation: relPods},       // redundant: d-rs-p1
			{FromUid: "p2", ToUid: "d", Relation: relPods},       // redundant, reversed direction
			{FromUid: "d", ToUid: "cm", Relation: relConfigMaps}, // redundant: p1 mounts cm
			{FromUid: "p1", ToUid: "cm", Relation: relConfigMaps},
			{FromUid: "sec", ToUid: "d", Relation: relSecrets},     // kept: no pod of d mounts sec
			{FromUid: "other", ToUid: "sec", Relation: relSecrets}, // other is not d's pod
			{FromUid: "d", ToUid: "cm2", Relation: relConfigMaps},  // kept
			{FromUid: "rs", ToUid: "other", Relation: relPods},     // kept: other's owner is not in a chain
		},
	}
	pruneRedundantEdges(g)
	var got []string
	for _, e := range g.Edges {
		got = append(got, e.FromUid+"-"+e.Relation+"->"+e.ToUid)
	}
	want := []string{
		"d-owned->rs", "rs-owned->p1", "rs-owned->p2", "p1-configmaps->cm",
		"sec-secrets->d", "other-secrets->sec", "d-configmaps->cm2", "rs-pods->other",
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("edges = %v\nwant    %v", got, want)
	}
}
