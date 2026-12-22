package kube

import (
	"context"
	"strings"
	"sync"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"

	ketuiv1 "ketui/gen/ketui/v1"
)

// printerColumns are the additionalPrinterColumns of one custom kind. They are in its CRD, which can
// be large and slow to get: it is read when the kind is opened, never for all kinds.
type printerColumns struct {
	reading sync.Mutex // held during the request, so that one runs at a time

	mu      sync.RWMutex
	readAt  time.Time // zero = not read yet
	eval    []*printerColumn
	columns []*ketuiv1.Column
}

// get returns the columns read so far (none before the first read).
func (p *printerColumns) get() (eval []*printerColumn, columns []*ketuiv1.Column, read bool) {
	if p == nil {
		return nil, nil, true
	}
	p.mu.RLock()
	defer p.mu.RUnlock()
	return p.eval, p.columns, !p.readAt.IsZero()
}

func (p *printerColumns) freshAt(now time.Time) bool {
	p.mu.RLock()
	defer p.mu.RUnlock()
	return !p.readAt.IsZero() && now.Sub(p.readAt) < discoveryTTL
}

func (p *printerColumns) set(cols []crdColumn, at time.Time) {
	eval, columns := compilePrinterColumns(cols)
	p.mu.Lock()
	defer p.mu.Unlock()
	p.eval, p.columns, p.readAt = eval, columns, at
}

// mayHaveCRD reports whether a kind can come from a CRD: their groups are domain names.
func mayHaveCRD(ki *kindInfo) bool {
	_, typed := typedColumns[ki.gvk.GroupKind()]
	return !typed && builtinByGVK(ki.gvk) == nil && strings.Contains(ki.gvk.Group, ".")
}

// readColumns reads the printer columns of a custom kind unless they are known. A kind whose CRD
// can't be read (RBAC, or it has none) only gets the age column.
func (cs *ctxState) readColumns(ctx context.Context, cl *ctxClients, ki *kindInfo) {
	p := ki.printer
	if p == nil || p.freshAt(cs.m.clock.Now()) {
		return
	}
	p.reading.Lock()
	defer p.reading.Unlock()
	if p.freshAt(cs.m.clock.Now()) {
		return
	}
	if priorityFunc(ctx)() == PriorityBackground {
		ctx = WithPriority(ctx, PriorityView) // a Watch may be waiting for `reading`: never hold it
	}
	crd, err := cl.pub.Dynamic.Resource(gvrCRDs).Get(ctx, ki.gvr.Resource+"."+ki.gvr.Group, metav1.GetOptions{})
	switch {
	case err == nil:
		p.set(crdColumns(crd, ki.gvr.Version), cs.m.clock.Now())
		cs.columnsRead(ki.gvr)
	case apierrors.IsNotFound(err), apierrors.IsForbidden(err):
		p.set(nil, cs.m.clock.Now())
	}
}

// columnsRead completes the Summaries that informers of a kind made before its columns were read.
func (cs *ctxState) columnsRead(gvr schema.GroupVersionResource) {
	cs.mu.Lock()
	defer cs.mu.Unlock()
	for key, ci := range cs.informers {
		if key.gvr == gvr && !key.meta && ci.noColumns {
			ci.noColumns = false
			if ci.started {
				go ci.resummarize()
			}
		}
	}
}

// crdColumns are the additionalPrinterColumns of one version of a CRD.
func crdColumns(crd *unstructured.Unstructured, version string) []crdColumn {
	versions, _, _ := unstructured.NestedSlice(crd.Object, "spec", "versions")
	for _, v := range versions {
		vm, ok := v.(map[string]any)
		if !ok || vm["name"] != version {
			continue
		}
		var cols []crdColumn
		raw, _ := vm["additionalPrinterColumns"].([]any)
		for _, c := range raw {
			cm, ok := c.(map[string]any)
			if !ok {
				continue
			}
			cc := crdColumn{}
			cc.Name, _ = cm["name"].(string)
			cc.Type, _ = cm["type"].(string)
			cc.JSONPath, _ = cm["jsonPath"].(string)
			cc.Priority = int32(toInt64(cm["priority"]))
			cols = append(cols, cc)
		}
		return cols
	}
	return nil
}
