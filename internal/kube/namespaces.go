package kube

import (
	"context"
	"sort"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// Namespaces lists the names of a Context's namespaces: at once from the cache when it has them, else
// from the API server's own cache (resourceVersion 0), as metadata.
func (m *manager) Namespaces(ctx context.Context, contextName string) ([]string, error) {
	cs, err := m.ctxState(contextName)
	if err != nil {
		return nil, err
	}
	var names []string
	if ci := cs.informer(informerKey{gvr: gvrNamespaces}); ci != nil && ci.isSynced() {
		for _, s := range ci.list() {
			names = append(names, s.GetRef().GetName())
		}
	} else {
		cl, err := cs.clients()
		if err != nil {
			return nil, err
		}
		list, err := cl.meta.Resource(gvrNamespaces).List(ctx, metav1.ListOptions{ResourceVersion: "0"})
		if err != nil {
			return nil, err
		}
		for _, n := range list.Items {
			names = append(names, n.Name)
		}
	}
	sort.Strings(names)
	return names, nil
}
