package kube

import (
	"context"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/rest"
)

// What the user opens must not queue in the socket behind the informers' lists.
func TestInformersHaveTheirOwnConnection(t *testing.T) {
	var mu sync.Mutex
	conns := map[string]string{} // by resource
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		conns[r.URL.Path] = r.RemoteAddr
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"kind":"List","apiVersion":"v1","metadata":{},"items":[]}`))
	}))
	srv.EnableHTTP2 = true
	srv.StartTLS()
	defer srv.Close()

	cfg := &rest.Config{Host: srv.URL, TLSClientConfig: rest.TLSClientConfig{Insecure: true}}
	user, err := dynamic.NewForConfig(cfg)
	if err != nil {
		t.Fatal(err)
	}
	bulk, err := newBulkClients(cfg)
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	for _, list := range []func() error{
		func() error { _, err := user.Resource(gvrIngresses).List(ctx, metav1.ListOptions{}); return err },
		func() error { _, err := user.Resource(gvrServices).List(ctx, metav1.ListOptions{}); return err },
		func() error { _, err := bulk.dynamic.Resource(gvrPods).List(ctx, metav1.ListOptions{}); return err },
		func() error { _, err := bulk.meta.Resource(gvrSecrets).List(ctx, metav1.ListOptions{}); return err },
	} {
		if err := list(); err != nil {
			t.Fatal(err)
		}
	}
	ingresses, services := conns["/apis/networking.k8s.io/v1/ingresses"], conns["/api/v1/services"]
	pods, secrets := conns["/api/v1/pods"], conns["/api/v1/secrets"]
	if ingresses != services || pods != secrets {
		t.Errorf("each group should share one connection: %v", conns)
	}
	if ingresses == pods {
		t.Error("informers share the connection of the user's requests")
	}
}
