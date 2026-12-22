package server

import (
	"encoding/json"
	"strings"

	"k8s.io/apimachinery/pkg/runtime/schema"

	"ketui/internal/kube"
)

const openAPIRefPrefix = "#/components/schemas/"

// jsonSchema returns the kind's OpenAPI v3 schema converted to a JSON Schema document, cached per
// (Context, GVK). It returns "" on any failure (best effort), and tries again the next time.
func (s *Server) jsonSchema(cl *kube.Clients, gvk schema.GroupVersionKind) string {
	key := strings.Join([]string{cl.Context, gvk.Group, gvk.Version, gvk.Kind}, "|")
	s.schemaMu.Lock()
	if v, ok := s.schemaCache[key]; ok {
		s.schemaMu.Unlock()
		return v
	}
	s.schemaMu.Unlock()

	out := s.buildSchema(cl, gvk)
	if out == "" {
		return ""
	}
	s.schemaMu.Lock()
	s.schemaCache[key] = out
	s.schemaMu.Unlock()
	return out
}

func (s *Server) buildSchema(cl *kube.Clients, gvk schema.GroupVersionKind) (out string) {
	defer func() {
		if r := recover(); r != nil {
			s.log.Debug("openapi schema conversion panicked", "err", r)
			out = ""
		}
	}()
	if cl.Discovery == nil {
		return ""
	}
	oc := cl.Discovery.OpenAPIV3()
	if oc == nil {
		return ""
	}
	paths, err := oc.Paths()
	if err != nil {
		return ""
	}
	p := "apis/" + gvk.Group + "/" + gvk.Version
	if gvk.Group == "" {
		p = "api/" + gvk.Version
	}
	gv, ok := paths[p]
	if !ok {
		return ""
	}
	raw, err := gv.Schema("application/json")
	if err != nil {
		return ""
	}
	return convertOpenAPI(raw, gvk.Group, gvk.Version, gvk.Kind)
}

// convertOpenAPI picks the schema of one GVK out of an OpenAPI v3 document and returns a JSON
// Schema (draft-07) with every schema it references under "definitions".
func convertOpenAPI(raw []byte, group, version, kind string) string {
	var doc struct {
		Components struct {
			Schemas map[string]any `json:"schemas"`
		} `json:"components"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		return ""
	}
	schemas := doc.Components.Schemas
	root := ""
	for name, sc := range schemas {
		m, _ := sc.(map[string]any)
		gvks, _ := m["x-kubernetes-group-version-kind"].([]any)
		for _, g := range gvks {
			gm, _ := g.(map[string]any)
			if gm["group"] == group && gm["version"] == version && gm["kind"] == kind {
				root = name
			}
		}
	}
	if root == "" {
		return ""
	}
	defs := map[string]any{}
	var visit func(name string)
	visit = func(name string) {
		if _, done := defs[name]; done {
			return
		}
		sc, ok := schemas[name]
		if !ok {
			return
		}
		defs[name] = nil // mark before recursing (cycles)
		var refs []string
		defs[name] = rewriteRefs(sc, &refs)
		for _, r := range refs {
			visit(r)
		}
	}
	visit(root)
	out := map[string]any{
		"$schema":     "http://json-schema.org/draft-07/schema#",
		"$ref":        "#/definitions/" + root,
		"definitions": defs,
	}
	b, err := json.Marshal(out)
	if err != nil {
		return ""
	}
	return string(b)
}

// rewriteRefs deep-copies v, turning OpenAPI component refs into JSON Schema definition refs and
// collecting the referenced names.
func rewriteRefs(v any, refs *[]string) any {
	switch x := v.(type) {
	case map[string]any:
		m := make(map[string]any, len(x))
		for k, val := range x {
			if k == "$ref" {
				if s, ok := val.(string); ok && strings.HasPrefix(s, openAPIRefPrefix) {
					name := strings.TrimPrefix(s, openAPIRefPrefix)
					*refs = append(*refs, name)
					m[k] = "#/definitions/" + name
					continue
				}
			}
			m[k] = rewriteRefs(val, refs)
		}
		return m
	case []any:
		a := make([]any, len(x))
		for i, val := range x {
			a[i] = rewriteRefs(val, refs)
		}
		return a
	default:
		return v
	}
}
