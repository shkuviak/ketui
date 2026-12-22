package server

import (
	"context"
	"sync/atomic"
	"testing"

	"connectrpc.com/connect"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/discovery"
	"k8s.io/client-go/openapi"

	ketuiv1 "ketui/gen/ketui/v1"
)

// countedOpenAPI counts the reads of the cluster's schemas, which are slow.
type countedOpenAPI struct {
	discovery.CachedDiscoveryInterface
	reads atomic.Int32
}

func (d *countedOpenAPI) OpenAPIV3() openapi.Client {
	d.reads.Add(1)
	return nil
}

func TestObjectsDoNotWaitForSchemas(t *testing.T) {
	h := newHarness(t, harnessOpts{objs: []runtime.Object{testDeployment()}})
	cl, err := h.mgr.Clients("dev")
	if err != nil {
		t.Fatal(err)
	}
	disc := &countedOpenAPI{CachedDiscoveryInterface: cl.Discovery}
	cl.Discovery = disc
	c, ctx := resClient(h), context.Background()

	if _, err := c.GetObject(ctx, connect.NewRequest(&ketuiv1.GetObjectRequest{Ref: deployRef("dev")})); err != nil {
		t.Fatal(err)
	}
	if n := disc.reads.Load(); n != 0 {
		t.Errorf("GetObject read the schemas %d times", n)
	}
	for want := int32(1); want <= 2; want++ { // a failure isn't remembered
		res, err := c.GetSchema(ctx, connect.NewRequest(&ketuiv1.GetSchemaRequest{Context: "dev", Kind: deployRef("dev").GetKind()}))
		if err != nil || res.Msg.GetJsonSchema() != "" {
			t.Errorf("GetSchema = %v, %v", res, err)
		}
		if n := disc.reads.Load(); n != want {
			t.Errorf("%d reads, want %d", n, want)
		}
	}
}
