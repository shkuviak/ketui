package kube

import (
	"k8s.io/client-go/discovery"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"

	ketuiv1 "ketui/gen/ketui/v1"
)

// lookupKind asks the cluster about one kind only: its API group, not all of them as discovery does.
// Opening a kind then never waits for the slowest group. nil = not found that way.
func (cs *ctxState) lookupKind(cl *ctxClients, k *ketuiv1.KindRef) *kindInfo {
	if ki := findKind(cs.kinds.lookedUp(), k); ki != nil {
		return ki
	}
	version := k.GetVersion()
	if version == "" {
		version = preferredVersion(cl.direct, k.GetGroup())
	}
	if version == "" {
		return nil
	}
	gv := schema.GroupVersion{Group: k.GetGroup(), Version: version}
	list, err := cl.direct.ServerResourcesForGroupVersion(gv.String())
	if err != nil {
		return nil
	}
	ki := findKind(kindsIn([]*metav1.APIResourceList{list}, subresourcesOf([]*metav1.APIResourceList{list})), k)
	if ki == nil {
		return nil
	}
	return cs.kinds.keep(ki)
}

func preferredVersion(d discovery.DiscoveryInterface, group string) string {
	if group == "" {
		return "v1"
	}
	groups, err := d.ServerGroups()
	if err != nil {
		return ""
	}
	for _, g := range groups.Groups {
		if g.Name == group {
			return g.PreferredVersion.Version
		}
	}
	return ""
}
