package server

import (
	"context"
	"strconv"
	"strings"

	"connectrpc.com/connect"
	networkingv1 "k8s.io/api/networking/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"

	ketuiv1 "ketui/gen/ketui/v1"
)

// URLs (technical-specs §7.6, rules in user-specs US-7.13): the URLs an Ingress or an HTTPRoute
// serves, for `o`. Read-only.

const gatewayGroup = "gateway.networking.k8s.io"

// ListURLs lists the URLs a resource serves.
func (s *Server) ListURLs(ctx context.Context, req *connect.Request[ketuiv1.ListURLsRequest]) (*connect.Response[ketuiv1.ListURLsResponse], error) {
	ref := req.Msg.GetRef()
	if ref == nil || ref.GetContext() == "" || ref.GetNamespace() == "" || ref.GetName() == "" {
		return nil, invalidArg("ref with context, namespace and name is required")
	}
	cl, err := s.opts.Manager.Clients(ref.GetContext())
	if err != nil {
		return nil, toConnect(err)
	}
	res := &ketuiv1.ListURLsResponse{}
	switch k := ref.GetKind(); {
	case k.GetGroup() == "networking.k8s.io" && k.GetKind() == "Ingress":
		ing, err := cl.Typed.NetworkingV1().Ingresses(ref.GetNamespace()).Get(ctx, ref.GetName(), getOpts)
		if err != nil {
			return nil, toConnect(err)
		}
		if res.Urls = ingressURLs(ing); len(res.Urls) == 0 {
			res.Reason = "Its rules have only wildcard hosts, or it has no host and no load balancer address yet."
		}
	case k.GetGroup() == gatewayGroup && k.GetKind() == "HTTPRoute":
		version := k.GetVersion()
		if version == "" {
			version = "v1"
		}
		gv := schema.GroupVersion{Group: gatewayGroup, Version: version}
		u, err := cl.Dynamic.Resource(gv.WithResource("httproutes")).Namespace(ref.GetNamespace()).Get(ctx, ref.GetName(), getOpts)
		if err != nil {
			return nil, toConnect(err)
		}
		var route httpRoute
		if err := runtime.DefaultUnstructuredConverter.FromUnstructured(u.Object, &route); err != nil {
			return nil, toConnect(err)
		}
		gateways := map[parentKey]*gateway{}
		for _, p := range route.Spec.ParentRefs {
			key, ok := p.gateway(route.Metadata.Namespace)
			if !ok || gateways[key] != nil {
				continue
			}
			g, err := cl.Dynamic.Resource(gv.WithResource("gateways")).Namespace(key.namespace).Get(ctx, key.name, getOpts)
			if err != nil {
				if ctx.Err() != nil {
					return nil, toConnect(ctx.Err())
				}
				continue // not found or not allowed: that parent gives no URL
			}
			var gw gateway
			if err := runtime.DefaultUnstructuredConverter.FromUnstructured(g.Object, &gw); err == nil {
				gateways[key] = &gw
			}
		}
		res.Urls = httpRouteURLs(&route, gateways)
		switch {
		case len(res.Urls) > 0:
		case len(gateways) == 0:
			res.Reason = "None of its parent Gateways can be read (not found, or not allowed)."
		default:
			res.Reason = "Its hostnames are all wildcards, or its Gateways have no matching HTTP(S) listener or no address yet."
		}
	default:
		return nil, invalidArg("only Ingresses and HTTPRoutes serve URLs")
	}
	return connect.NewResponse(res), nil
}

// urlSet collects URLs in order, without duplicates.
type urlSet struct {
	list []string
	seen map[string]bool
}

// add appends scheme://host[:port]path; the port is left out when it is the scheme's default.
func (u *urlSet) add(secure bool, host string, port int32, path string) {
	if strings.Contains(host, ":") && !strings.HasPrefix(host, "[") {
		host = "[" + host + "]" // IPv6 address
	}
	scheme, def := "http", int32(80)
	if secure {
		scheme, def = "https", 443
	}
	if port != 0 && port != def {
		host += ":" + strconv.Itoa(int(port))
	}
	s := scheme + "://" + host + path
	if u.seen == nil {
		u.seen = map[string]bool{}
	}
	if !u.seen[s] {
		u.seen[s] = true
		u.list = append(u.list, s)
	}
}

// openablePath is a path a browser can open: `/` for an empty or regex path.
func openablePath(p string) string {
	if p == "" || !strings.HasPrefix(p, "/") || strings.ContainsAny(p, `()[]{}*+?^$|\`) {
		return "/"
	}
	return p
}

// ---- Ingress ----

// ingressURLs: one URL per rule host and path, https when a TLS entry covers the host (a TLS
// entry without hosts covers all). Rules without a host, and a lone default backend, are reached
// through the load balancer addresses. Wildcard hosts can't be opened and are skipped.
func ingressURLs(o *networkingv1.Ingress) []string {
	var addrs []string
	for _, in := range o.Status.LoadBalancer.Ingress {
		if in.IP != "" {
			addrs = append(addrs, in.IP)
		} else if in.Hostname != "" {
			addrs = append(addrs, in.Hostname)
		}
	}
	tls, tlsAll := map[string]bool{}, false
	for _, t := range o.Spec.TLS {
		tlsAll = tlsAll || len(t.Hosts) == 0
		for _, h := range t.Hosts {
			tls[h] = true
		}
	}
	var out urlSet
	for _, r := range o.Spec.Rules {
		if strings.Contains(r.Host, "*") {
			continue
		}
		hosts := addrs
		if r.Host != "" {
			hosts = []string{r.Host}
		}
		paths := []string{"/"}
		if r.HTTP != nil && len(r.HTTP.Paths) > 0 {
			paths = paths[:0]
			for _, p := range r.HTTP.Paths {
				paths = append(paths, openablePath(p.Path))
			}
		}
		secure := tlsAll || (r.Host != "" && tls[r.Host])
		for _, h := range hosts {
			for _, p := range paths {
				out.add(secure, h, 0, p)
			}
		}
	}
	if len(o.Spec.Rules) == 0 && o.Spec.DefaultBackend != nil {
		for _, a := range addrs {
			out.add(tlsAll, a, 0, "/")
		}
	}
	return out.list
}

// ---- HTTPRoute (Gateway API; only the fields used here, no gateway-api dependency) ----

type httpRoute struct {
	Metadata struct {
		Namespace string `json:"namespace"`
	} `json:"metadata"`
	Spec struct {
		ParentRefs []parentRef `json:"parentRefs"`
		Hostnames  []string    `json:"hostnames"`
		Rules      []struct {
			Matches []struct {
				Path *struct {
					Type  string `json:"type"`
					Value string `json:"value"`
				} `json:"path"`
			} `json:"matches"`
		} `json:"rules"`
	} `json:"spec"`
}

type parentRef struct {
	Group       *string `json:"group"`
	Kind        *string `json:"kind"`
	Namespace   *string `json:"namespace"`
	Name        string  `json:"name"`
	SectionName *string `json:"sectionName"`
	Port        *int32  `json:"port"`
}

type parentKey struct{ namespace, name string }

// gateway reports the Gateway a parentRef names (group and kind default to the Gateway API's
// Gateway, the namespace to the route's).
func (p parentRef) gateway(routeNS string) (parentKey, bool) {
	if (p.Group != nil && *p.Group != gatewayGroup) || (p.Kind != nil && *p.Kind != "Gateway") || p.Name == "" {
		return parentKey{}, false
	}
	ns := routeNS
	if p.Namespace != nil && *p.Namespace != "" {
		ns = *p.Namespace
	}
	return parentKey{ns, p.Name}, true
}

type gateway struct {
	Spec struct {
		Listeners []struct {
			Name     string  `json:"name"`
			Hostname *string `json:"hostname"`
			Port     int32   `json:"port"`
			Protocol string  `json:"protocol"`
		} `json:"listeners"`
	} `json:"spec"`
	Status struct {
		Addresses []struct {
			Value string `json:"value"`
		} `json:"addresses"`
	} `json:"status"`
}

// hostMatches reports whether a listener hostname ("" = any, "*.example.com" = one or more
// labels in front) accepts a host.
func hostMatches(listener, host string) bool {
	if listener == "" || listener == host {
		return true
	}
	if suffix, ok := strings.CutPrefix(listener, "*"); ok {
		return strings.HasSuffix(host, suffix) && len(host) > len(suffix)
	}
	return false
}

// httpRouteURLs: for each parent Gateway listener the route attaches to (sectionName and port
// narrow the listeners; only HTTP and HTTPS ones serve URLs), one URL per route hostname the
// listener accepts and per path match. A route without hostnames is reached through the
// listener's hostname, or when it has none (or a wildcard), the Gateway's addresses. Wildcard
// hostnames are skipped; a regex path becomes `/`; the port shows when it isn't the default.
func httpRouteURLs(r *httpRoute, gateways map[parentKey]*gateway) []string {
	ns := r.Metadata.Namespace
	var paths []string
	for _, rule := range r.Spec.Rules {
		if len(rule.Matches) == 0 {
			paths = append(paths, "/")
		}
		for _, m := range rule.Matches {
			if m.Path == nil || m.Path.Type == "RegularExpression" {
				paths = append(paths, "/")
			} else {
				paths = append(paths, openablePath(m.Path.Value))
			}
		}
	}
	if len(paths) == 0 {
		paths = []string{"/"}
	}
	var out urlSet
	for _, p := range r.Spec.ParentRefs {
		key, ok := p.gateway(ns)
		g := gateways[key]
		if !ok || g == nil {
			continue
		}
		for _, l := range g.Spec.Listeners {
			if (p.SectionName != nil && *p.SectionName != l.Name) || (p.Port != nil && *p.Port != l.Port) {
				continue
			}
			if l.Protocol != "HTTP" && l.Protocol != "HTTPS" {
				continue
			}
			lh := ""
			if l.Hostname != nil {
				lh = *l.Hostname
			}
			var hosts []string
			if len(r.Spec.Hostnames) > 0 {
				for _, h := range r.Spec.Hostnames {
					if !strings.Contains(h, "*") && hostMatches(lh, h) {
						hosts = append(hosts, h)
					}
				}
			} else if lh != "" && !strings.Contains(lh, "*") {
				hosts = []string{lh}
			} else {
				for _, a := range g.Status.Addresses {
					if a.Value != "" {
						hosts = append(hosts, a.Value)
					}
				}
			}
			for _, h := range hosts {
				for _, path := range paths {
					out.add(l.Protocol == "HTTPS", h, l.Port, path)
				}
			}
		}
	}
	return out.list
}
