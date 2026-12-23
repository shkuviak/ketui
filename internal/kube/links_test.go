package kube

import (
	"context"
	"errors"
	"reflect"
	"sort"
	"testing"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	clienttesting "k8s.io/client-go/testing"

	ketuiv1 "ketui/gen/ketui/v1"
)

func gwObj(t *testing.T, gvr schema.GroupVersionResource, ns, name, spec string, lbls ...string) *unstructured.Unstructured {
	t.Helper()
	u := customObj(gvr, extraCustomKinds[gvr], withLabels(om(ns, name, name), lbls...), "")
	u.Object["spec"] = fromJSON(t, spec)
	return u
}

func hpaObj(t *testing.T, name, scaleTarget string) *unstructured.Unstructured {
	return &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "autoscaling/v2", "kind": "HorizontalPodAutoscaler",
		"metadata": map[string]any{"namespace": "shop", "name": name, "uid": name},
		"spec":     map[string]any{"scaleTargetRef": fromJSON(t, scaleTarget), "maxReplicas": int64(3)},
	}}
}

func podUsingAbsent() runtime.Object {
	p := runningPod(om("shop", "pod", "pod"), "n1")
	configMap := func(name string, optional *bool) corev1.Volume {
		return vol(name, corev1.VolumeSource{ConfigMap: &corev1.ConfigMapVolumeSource{LocalObjectReference: corev1.LocalObjectReference{Name: name}, Optional: optional}})
	}
	yes := true
	p.Spec.Volumes = []corev1.Volume{configMap("absent", nil), configMap("absent-optional", &yes)}
	return p
}

func target(gk schema.GroupKind, name string) string {
	return `{"targetRefs":[{"group":"` + gk.Group + `","kind":"` + gk.Kind + `","name":"` + name + `"}]}`
}

// A route in shop, attached to a Gateway of infra, that sends to a Service of shop and one of pay.
const routeSpec = `{
  "parentRefs":[{"name":"public","namespace":"infra","sectionName":"https"}],
  "rules":[{"backendRefs":[{"name":"api","port":80},{"name":"ledger","namespace":"pay","port":80}],
            "filters":[{"type":"RequestMirror","requestMirror":{"backendRef":{"name":"shadow","port":80}}}]}]}`

func linkFixture(t *testing.T) []runtime.Object {
	policy := func(gvr schema.GroupVersionResource, ns, name, spec string) runtime.Object {
		return gwObj(t, gvr, ns, name, spec)
	}
	return []runtime.Object{
		gwObj(t, gvrHTTPRoutes, "shop", "http", routeSpec),
		gwObj(t, gvrGRPCRoutes, "shop", "grpc", routeSpec),
		gwObj(t, gvrTLSRoutes, "shop", "tls", routeSpec),
		gwObj(t, gvrHTTPRoutes, "shop", "via-set", `{"parentRefs":[{"kind":"ListenerSet","name":"extra","sectionName":"team"}],"rules":[{"backendRefs":[{"name":"gone","port":80}]}]}`),
		gwObj(t, gvrGateways, "infra", "public", `{}`, "tier", "edge"),
		gwObj(t, gvrListenerSets, "shop", "extra", `{"parentRef":{"name":"public","namespace":"infra"}}`),
		service(om("shop", "api", "api"), nil), service(om("pay", "ledger", "ledger"), nil), service(om("shop", "shadow", "shadow"), nil),
		service(om("shop", "ledger", "wrong-ns"), nil),

		hpaObj(t, "hpa", `{"apiVersion":"apps/v1","kind":"Deployment","name":"web"}`),
		hpaObj(t, "hpa-gone", `{"apiVersion":"apps/v1","kind":"Deployment","name":"gone"}`),
		hpaObj(t, "hpa-custom", `{"apiVersion":"example.com/v1","kind":"Widget","name":"w"}`),
		deployment(om("shop", "web", "web"), 1, 1), widget(om("shop", "w", "w"), "True"),
		podUsingAbsent(), nodeObj("n1", "n1", true),

		policy(gvrSecurityPolicies, "shop", "sp-http", target(gkHTTPRoute, "http")),
		policy(gvrBackendTrafficPolicies, "shop", "btp-grpc", target(gkGRPCRoute, "grpc")),
		policy(gvrSecurityPolicies, "shop", "sp-tls", target(gkTLSRoute, "tls")),
		policy(gvrClientTrafficPolicies, "infra", "ctp", `{"targetSelectors":[{"kind":"Gateway","matchLabels":{"tier":"edge"}}]}`),
		policy(gvrClientTrafficPolicies, "infra", "ctp-https", `{"targetRefs":[{"group":"gateway.networking.k8s.io","kind":"Gateway","name":"public","sectionName":"https"}]}`),
		policy(gvrClientTrafficPolicies, "infra", "ctp-http", `{"targetRefs":[{"group":"gateway.networking.k8s.io","kind":"Gateway","name":"public","sectionName":"http"}]}`),
		policy(gvrClientTrafficPolicies, "shop", "ctp-set", target(gkListenerSet, "extra")),
		policy(gvrSecurityPolicies, "shop", "sp-other-ns", target(gkGateway, "public")), // not the Gateway's namespace
		policy(gvrBackendTLSPolicies, "pay", "tls-ledger", target(gkService, "ledger")),
		policy(gvrBackendTLSPolicies, "shop", "tls-unused", target(gkService, "ledger")),
		policy(gvrBackendTrafficPolicies, "shop", "btp-api", target(gkService, "api")),
	}
}

// evalLink evaluates a link Relation until all it reads is loaded: uid → via, and the notices.
func evalLink(t *testing.T, cs *ctxState, gk schema.GroupKind, name, rel string) (map[string]string, []string) {
	t.Helper()
	ki, err := cs.resolve(context.Background(), kindRefOf(gk.Group, gk.Kind))
	if err != nil {
		t.Fatal(err)
	}
	leases := newLeaseSet(cs)
	defer leases.releaseAll()
	leases.addFixed(cs.acquireKind(ki, ""))
	var got map[string]string
	var notices []string
	eventually(t, gk.Kind+" "+rel, func() bool {
		if !leases.synced() {
			return false
		}
		from, ok := cs.findObject(ki.gvr, "shop", name, "")
		if !ok {
			t.Fatalf("no %s %s", gk.Kind, name)
		}
		r := cs.evalRelation(context.Background(), from, rel)
		leases.setDynamic(r.needs, r.soft...)
		if !leases.synced() {
			return false
		}
		got, notices = map[string]string{}, r.notices
		for _, n := range r.members {
			got[string(n.uid())] = n.summary().GetFields()[fieldVia]
		}
		return true
	})
	return got, notices
}

func TestLinkRelations(t *testing.T) {
	e := newTestEnv(t, realClock{}, Options{LazyKindDelayMs: 1}, linkFixture(t)...)
	cs := e.warm(t)
	inherited := func(own, kind string) map[string]string {
		return map[string]string{
			own: "this " + kind, "ctp": "gateway/public", "ctp-https": "gateway/public · listener https",
			"tls-ledger": "service/ledger", "btp-api": "service/api",
		}
	}
	backends := map[string]string{"api": "", "ledger": "", "shadow": ""}
	cases := []struct {
		gk        schema.GroupKind
		name, rel string
		want      map[string]string
		notices   []string
	}{
		{gkHTTPRoute, "http", relPolicies, inherited("sp-http", "httproute"), nil},
		{gkGRPCRoute, "grpc", relPolicies, inherited("btp-grpc", "grpcroute"), nil},
		{gkTLSRoute, "tls", relPolicies, inherited("sp-tls", "tlsroute"), nil},
		{gkHTTPRoute, "http", relBackends, backends, nil},
		{gkGRPCRoute, "grpc", relBackends, backends, nil},
		{gkTLSRoute, "tls", relBackends, backends, nil},
		{gkHTTPRoute, "http", relGateways, map[string]string{"public": ""}, nil},
		// Through a ListenerSet: the Gateway's policies apply, those of one of its listeners don't.
		{gkHTTPRoute, "via-set", relGateways, map[string]string{"extra": "", "public": ""}, nil},
		{gkHTTPRoute, "via-set", relPolicies, map[string]string{"ctp-set": "listenerset/extra", "ctp": "gateway/public"}, nil},
		{gkHTTPRoute, "via-set", relBackends, map[string]string{}, []string{"service/gone not found in shop"}},
		// An HPA's target: a built-in kind, or any other that can be scaled.
		{gkHPA, "hpa", relTarget, map[string]string{"web": ""}, nil},
		{gkHPA, "hpa-custom", relTarget, map[string]string{"w": ""}, nil},
		{gkHPA, "hpa-gone", relTarget, map[string]string{}, []string{"deployment/gone not found in shop"}},
		{gkPod, "pod", relNode, map[string]string{"n1": ""}, nil},
		{gkPod, "pod", relConfigMaps, map[string]string{}, []string{"configmap/absent not found in shop"}},
	}
	for _, c := range cases {
		got, notices := evalLink(t, cs, c.gk, c.name, c.rel)
		if !reflect.DeepEqual(got, c.want) || !reflect.DeepEqual(notices, c.notices) {
			t.Errorf("%s/%s %s:\n got %v %q\nwant %v %q", c.gk.Kind, c.name, c.rel, got, notices, c.want, c.notices)
		}
	}
	if s := cs.runningInformer(informerKey{gvr: gvrSecurityPolicies}); s != nil {
		t.Error("the policies of all namespaces were listed")
	}
}

func relState(t *testing.T, ch <-chan *ketuiv1.WatchEvent, vias map[string]string, notices *[]string) ketuiv1.WatchEvent_Type {
	t.Helper()
	ev := next(t, ch)
	switch ev.Type {
	case evAdded, evModified:
		for _, s := range ev.Summaries {
			vias[s.GetRef().GetUid()] = s.GetFields()[fieldVia]
		}
	case evDeleted:
		for _, s := range ev.Summaries {
			delete(vias, s.GetRef().GetUid())
		}
	case evStatus:
		if ev.Status.GetCode() != codeOK {
			t.Fatalf("status %v", ev.Status)
		}
		*notices = ev.Status.GetNotices()
	}
	return ev.Type
}

// A policy kind that can't be listed is a notice, not an error: the other policies still show. When the
// route changes, so does the reason a policy is there, though the policy itself didn't change.
func TestWatchPolicies(t *testing.T) {
	both := gwObj(t, gvrBackendTrafficPolicies, "shop", "both", `{"targetRefs":[
	  {"group":"gateway.networking.k8s.io","kind":"HTTPRoute","name":"r"},{"group":"","kind":"Service","name":"api"}]}`)
	route := func(backend string) *unstructured.Unstructured {
		return gwObj(t, gvrHTTPRoutes, "shop", "r", `{"rules":[{"backendRefs":[{"name":"`+backend+`"}]}]}`)
	}
	e := newTestEnv(t, realClock{}, Options{LazyKindDelayMs: 1}, both, route("api"), service(om("shop", "api", "api"), nil), service(om("shop", "web", "web"), nil))
	e.fc.dyn.PrependReactor("list", "securitypolicies", func(clienttesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewForbidden(schema.GroupResource{Group: envoyGroup, Resource: "securitypolicies"}, "", errors.New("rbac says no"))
	})
	e.warm(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	ch, err := e.m.Watch(ctx, relWatch(&ketuiv1.ResourceRef{Kind: kindRefOf(gatewayGroup, "HTTPRoute"), Namespace: "shop", Name: "r"}, relPolicies))
	if err != nil {
		t.Fatal(err)
	}
	vias, notices := map[string]string{}, []string(nil)
	for relState(t, ch, vias, &notices) != evSynced {
	}
	if want := map[string]string{"both": "this httproute, service/api"}; !reflect.DeepEqual(vias, want) {
		t.Fatalf("policies %v, want %v", vias, want)
	}
	sort.Strings(notices)
	if want := []string{"No permission to list SecurityPolicy in shop"}; !reflect.DeepEqual(notices, want) {
		t.Fatalf("notices %q, want %q", notices, want)
	}

	r := route("web")
	r.SetResourceVersion("99")
	e.update(t, r)
	for vias["both"] != "this httproute" {
		relState(t, ch, vias, &notices)
	}
}
