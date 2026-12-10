package server

import (
	"context"
	"reflect"
	"testing"

	"connectrpc.com/connect"
	networkingv1 "k8s.io/api/networking/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"

	ketuiv1 "ketui/gen/ketui/v1"
	"ketui/gen/ketui/v1/ketuiv1connect"
)

func TestIngressURLs(t *testing.T) {
	rule := func(host string, paths ...string) networkingv1.IngressRule {
		r := networkingv1.IngressRule{Host: host}
		if len(paths) > 0 {
			r.HTTP = &networkingv1.HTTPIngressRuleValue{}
			for _, p := range paths {
				r.HTTP.Paths = append(r.HTTP.Paths, networkingv1.HTTPIngressPath{Path: p})
			}
		}
		return r
	}
	ing := func(tls []networkingv1.IngressTLS, addrs []string, rules ...networkingv1.IngressRule) *networkingv1.Ingress {
		o := &networkingv1.Ingress{Spec: networkingv1.IngressSpec{TLS: tls, Rules: rules}}
		for _, a := range addrs {
			o.Status.LoadBalancer.Ingress = append(o.Status.LoadBalancer.Ingress, networkingv1.IngressLoadBalancerIngress{IP: a})
		}
		return o
	}
	cases := []struct {
		name string
		in   *networkingv1.Ingress
		want []string
	}{
		{
			name: "https only for TLS hosts, one URL per path",
			in: ing([]networkingv1.IngressTLS{{Hosts: []string{"api.example.com"}}}, nil,
				rule("api.example.com", "/", "/v2"),
				rule("web.example.com")),
			want: []string{"https://api.example.com/", "https://api.example.com/v2", "http://web.example.com/"},
		},
		{
			name: "a TLS entry without hosts covers every host",
			in:   ing([]networkingv1.IngressTLS{{SecretName: "default-cert"}}, nil, rule("web.example.com", "/app")),
			want: []string{"https://web.example.com/app"},
		},
		{
			name: "regex and empty paths become /, duplicates collapse",
			in:   ing(nil, nil, rule("api.example.com", "/api(/|$)(.*)", "", "/")),
			want: []string{"http://api.example.com/"},
		},
		{
			name: "wildcard hosts are skipped; a rule without a host uses the load balancer",
			in:   ing(nil, []string{"203.0.113.7", "2001:db8::1"}, rule("*.example.com", "/"), rule("", "/health")),
			want: []string{"http://203.0.113.7/health", "http://[2001:db8::1]/health"},
		},
		{
			name: "a lone default backend is reached through the load balancer",
			in: func() *networkingv1.Ingress {
				o := ing(nil, []string{"198.51.100.1"})
				o.Spec.DefaultBackend = &networkingv1.IngressBackend{}
				return o
			}(),
			want: []string{"http://198.51.100.1/"},
		},
		{
			name: "no host and no address: nothing to open",
			in:   ing(nil, nil, rule("", "/")),
			want: nil,
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := ingressURLs(c.in); !reflect.DeepEqual(got, c.want) {
				t.Errorf("got %q, want %q", got, c.want)
			}
		})
	}
}

// listener and gw build Gateway API objects as the API serves them (unstructured JSON).
func listener(name, protocol string, port int64, hostname string) map[string]any {
	l := map[string]any{"name": name, "protocol": protocol, "port": port}
	if hostname != "" {
		l["hostname"] = hostname
	}
	return l
}

func gw(ns, name string, addrs []string, listeners ...map[string]any) *unstructured.Unstructured {
	ls := make([]any, len(listeners))
	for i, l := range listeners {
		ls[i] = l
	}
	as := make([]any, len(addrs))
	for i, a := range addrs {
		as[i] = map[string]any{"type": "IPAddress", "value": a}
	}
	return &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "gateway.networking.k8s.io/v1", "kind": "Gateway",
		"metadata": map[string]any{"namespace": ns, "name": name},
		"spec":     map[string]any{"gatewayClassName": "envoy", "listeners": ls},
		"status":   map[string]any{"addresses": as},
	}}
}

func route(ns, name string, parents []map[string]any, hostnames []string, paths ...map[string]any) *unstructured.Unstructured {
	ps := make([]any, len(parents))
	for i, p := range parents {
		ps[i] = p
	}
	hs := make([]any, len(hostnames))
	for i, h := range hostnames {
		hs[i] = h
	}
	matches := make([]any, len(paths))
	for i, p := range paths {
		matches[i] = map[string]any{"path": p}
	}
	rule := map[string]any{}
	if len(matches) > 0 {
		rule["matches"] = matches
	}
	return &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "gateway.networking.k8s.io/v1", "kind": "HTTPRoute",
		"metadata": map[string]any{"namespace": ns, "name": name},
		"spec":     map[string]any{"parentRefs": ps, "hostnames": hs, "rules": []any{rule}},
	}}
}

func prefix(v string) map[string]any { return map[string]any{"type": "PathPrefix", "value": v} }

func TestHTTPRouteURLs(t *testing.T) {
	gws := map[parentKey]*gateway{}
	add := func(u *unstructured.Unstructured) {
		var g gateway
		if err := runtime.DefaultUnstructuredConverter.FromUnstructured(u.Object, &g); err != nil {
			t.Fatal(err)
		}
		gws[parentKey{u.GetNamespace(), u.GetName()}] = &g
	}
	add(gw("infra", "public", []string{"203.0.113.9"},
		listener("http", "HTTP", 80, ""),
		listener("https", "HTTPS", 443, "*.example.com"),
		listener("tcp", "TCP", 5432, "")))
	add(gw("apps", "internal", []string{"10.0.0.5"}, listener("web", "HTTP", 8080, "")))

	public := map[string]any{"name": "public", "namespace": "infra"}
	cases := []struct {
		name string
		in   *unstructured.Unstructured
		want []string
	}{
		{
			name: "each listener the hostname fits: http everywhere, https only under *.example.com",
			in:   route("apps", "shop", []map[string]any{public}, []string{"shop.example.com", "shop.acme.io"}, prefix("/"), prefix("/cart")),
			want: []string{
				"http://shop.example.com/", "http://shop.example.com/cart", "http://shop.acme.io/", "http://shop.acme.io/cart",
				"https://shop.example.com/", "https://shop.example.com/cart",
			},
		},
		{
			name: "sectionName picks one listener",
			in:   route("apps", "shop", []map[string]any{{"name": "public", "namespace": "infra", "sectionName": "https"}}, []string{"shop.example.com"}),
			want: []string{"https://shop.example.com/"},
		},
		{
			name: "no hostnames: the Gateway's address (wildcard listener hostname), with a non-default port; regex paths open /",
			in: route("apps", "api", []map[string]any{{"name": "internal"}, {"name": "missing"}, {"name": "svc", "kind": "Service", "group": ""}}, nil,
				map[string]any{"type": "RegularExpression", "value": "/v[0-9]+/.*"}),
			want: []string{"http://10.0.0.5:8080/"},
		},
		{
			name: "wildcard hostnames are skipped",
			in:   route("apps", "any", []map[string]any{public}, []string{"*.example.com"}),
			want: nil,
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			var r httpRoute
			if err := runtime.DefaultUnstructuredConverter.FromUnstructured(c.in.Object, &r); err != nil {
				t.Fatal(err)
			}
			if got := httpRouteURLs(&r, gws); !reflect.DeepEqual(got, c.want) {
				t.Errorf("got %q\nwant %q", got, c.want)
			}
		})
	}
}

func TestListURLs(t *testing.T) {
	ing := &networkingv1.Ingress{
		TypeMeta:   metav1.TypeMeta{APIVersion: "networking.k8s.io/v1", Kind: "Ingress"},
		ObjectMeta: metav1.ObjectMeta{Namespace: "default", Name: "web"},
		Spec: networkingv1.IngressSpec{
			TLS:   []networkingv1.IngressTLS{{Hosts: []string{"web.example.com"}}},
			Rules: []networkingv1.IngressRule{{Host: "web.example.com"}},
		},
	}
	h := newHarness(t, harnessOpts{objs: []runtime.Object{
		ing,
		route("default", "api", []map[string]any{{"name": "gw"}}, []string{"api.example.com"}, prefix("/v1")),
		route("default", "orphan", []map[string]any{{"name": "gone"}}, []string{"orphan.example.com"}),
	}})
	// The fake guesses resources from kinds ("Gateway" → "gatewaies"): add it as the API serves it.
	gvr := schema.GroupVersionResource{Group: gatewayGroup, Version: "v1", Resource: "gateways"}
	if err := h.dyn.Tracker().Create(gvr, gw("default", "gw", nil, listener("https", "HTTPS", 443, "")), "default"); err != nil {
		t.Fatal(err)
	}
	c := ketuiv1connect.NewURLServiceClient(h.bearer(), h.http.URL)
	ctx := context.Background()
	list := func(group, kind, name string) (*ketuiv1.ListURLsResponse, error) {
		res, err := c.ListURLs(ctx, connect.NewRequest(&ketuiv1.ListURLsRequest{Ref: &ketuiv1.ResourceRef{
			Context: "dev", Kind: &ketuiv1.KindRef{Group: group, Version: "v1", Kind: kind}, Namespace: "default", Name: name,
		}}))
		if err != nil {
			return nil, err
		}
		return res.Msg, nil
	}

	if r, err := list("networking.k8s.io", "Ingress", "web"); err != nil || !reflect.DeepEqual(r.GetUrls(), []string{"https://web.example.com/"}) {
		t.Fatalf("ingress: %v %v", r, err)
	}
	if r, err := list(gatewayGroup, "HTTPRoute", "api"); err != nil || !reflect.DeepEqual(r.GetUrls(), []string{"https://api.example.com/v1"}) {
		t.Fatalf("httproute: %v %v", r, err)
	}
	if r, err := list(gatewayGroup, "HTTPRoute", "orphan"); err != nil || len(r.GetUrls()) != 0 || r.GetReason() == "" {
		t.Fatalf("route without a readable Gateway: %v %v", r, err)
	}
	if _, err := list(gatewayGroup, "HTTPRoute", "nope"); connect.CodeOf(err) != connect.CodeNotFound {
		t.Fatalf("unknown route: %v", err)
	}
	if _, err := list("", "Service", "web"); connect.CodeOf(err) != connect.CodeInvalidArgument {
		t.Fatalf("other kinds: %v", err)
	}
}
