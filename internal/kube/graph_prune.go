package kube

import ketuiv1 "ketui/gen/ketui/v1"

// pruneRedundantEdges removes edges that only repeat what a longer path in the graph already shows,
// so the drawing stays readable:
//   - a "pods" edge A–P when P's direct owner is in the graph, is not A, and is itself owned by A
//     (Deployment–Pod when Deployment–ReplicaSet–Pod is drawn);
//   - a configmaps/secrets/pvcs edge A–V from a non-Pod A when a Pod owned by A also links to V
//     (Deployment–ConfigMap when the Deployment's pods mount it).
//
// Traversal is not affected: this runs on the finished graph.
func pruneRedundantEdges(g *ketuiv1.Graph) {
	sums := map[string]*ketuiv1.Summary{}
	for _, n := range g.Nodes {
		sums[n.GetSummary().GetRef().GetUid()] = n.GetSummary()
	}
	directOwner := func(uid string) string {
		s := sums[uid]
		if s == nil {
			return ""
		}
		for _, o := range s.GetOwners() {
			if o.GetController() {
				return o.GetUid()
			}
		}
		if len(s.GetOwners()) > 0 {
			return s.GetOwners()[0].GetUid()
		}
		return ""
	}
	// ownedBy reports whether anc is an owner of uid, at any level, through nodes of the graph.
	ownedBy := func(uid, anc string) bool {
		seen := map[string]bool{}
		for cur := directOwner(uid); cur != "" && !seen[cur]; cur = directOwner(cur) {
			if cur == anc {
				return true
			}
			seen[cur] = true
			if sums[cur] == nil {
				return false
			}
		}
		return false
	}
	kindOf := func(uid string) string { return sums[uid].GetRef().GetKind().GetKind() }
	isVolumeRel := func(rel string) bool { return rel == relConfigMaps || rel == relSecrets || rel == relPVCs }

	// Pods linked to each volume.
	podVolumes := map[string][]string{} // volume uid -> pod uids
	for _, e := range g.Edges {
		if !isVolumeRel(e.Relation) {
			continue
		}
		if kindOf(e.FromUid) == "Pod" {
			podVolumes[e.ToUid] = append(podVolumes[e.ToUid], e.FromUid)
		} else if kindOf(e.ToUid) == "Pod" {
			podVolumes[e.FromUid] = append(podVolumes[e.FromUid], e.ToUid)
		}
	}

	kept := g.Edges[:0]
	for _, e := range g.Edges {
		if redundantEdge(e, kindOf, directOwner, ownedBy, podVolumes, isVolumeRel) {
			continue
		}
		kept = append(kept, e)
	}
	g.Edges = kept
}

func redundantEdge(e *ketuiv1.GraphEdge, kindOf, directOwner func(string) string, ownedBy func(string, string) bool,
	podVolumes map[string][]string, isVolumeRel func(string) bool) bool {
	switch {
	case e.Relation == relPods:
		a, p := e.FromUid, e.ToUid
		if kindOf(a) == "Pod" {
			a, p = p, a
		}
		if kindOf(p) != "Pod" {
			return false
		}
		mid := directOwner(p)
		return mid != "" && mid != a && kindOf(mid) != "" && ownedBy(mid, a)
	case isVolumeRel(e.Relation):
		a, v := e.FromUid, e.ToUid
		if kindOf(a) == "Pod" || kindOf(v) == "Pod" {
			return false
		}
		switch kindOf(a) {
		case "ConfigMap", "Secret", "PersistentVolumeClaim":
			a, v = v, a
		}
		for _, p := range podVolumes[v] {
			if ownedBy(p, a) {
				return true
			}
		}
	}
	return false
}
