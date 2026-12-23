package kube

import (
	"k8s.io/apimachinery/pkg/api/meta"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/tools/cache"
)

// Index names (technical-specs §6.2).
const (
	idxOwnerUID    = "owner-uid"
	idxNodeName    = "node-name"
	idxVolume      = "volume" // values: "<Kind>/<ns>/<name>" for the ConfigMaps, Secrets, PVCs a pod uses (volumes, env, imagePullSecrets)
	idxInvolvedUID = "involved-uid"
)

func indexersFor(gvr schema.GroupVersionResource) cache.Indexers {
	ix := cache.Indexers{
		cache.NamespaceIndex: cache.MetaNamespaceIndexFunc,
		idxOwnerUID:          ownerUIDIndex,
	}
	switch gvr {
	case gvrPods:
		ix[idxNodeName] = nodeNameIndex
		ix[idxVolume] = volumeIndex
	case gvrEvents:
		ix[idxInvolvedUID] = involvedUIDIndex
	}
	return ix
}

func ownerUIDIndex(obj any) ([]string, error) {
	acc, err := meta.Accessor(obj)
	if err != nil {
		return nil, nil
	}
	refs := acc.GetOwnerReferences()
	out := make([]string, 0, len(refs))
	for _, r := range refs {
		out = append(out, string(r.UID))
	}
	return out, nil
}

func nodeNameIndex(obj any) ([]string, error) {
	u, ok := obj.(*unstructured.Unstructured)
	if !ok {
		return nil, nil
	}
	n, _, _ := unstructured.NestedString(u.Object, "spec", "nodeName")
	if n == "" {
		return nil, nil
	}
	return []string{n}, nil
}

func volumeIndex(obj any) ([]string, error) {
	u, ok := obj.(*unstructured.Unstructured)
	if !ok {
		return nil, nil
	}
	spec, _, _ := unstructured.NestedMap(u.Object, "spec")
	var out []string
	for _, r := range volumeRefsFromSpec(spec) {
		out = append(out, volumeKey(r.kind, u.GetNamespace(), r.name))
	}
	return out, nil
}

func involvedUIDIndex(obj any) ([]string, error) {
	u, ok := obj.(*unstructured.Unstructured)
	if !ok {
		return nil, nil
	}
	io, _, _ := unstructured.NestedStringMap(u.Object, "involvedObject")
	var out []string
	if uid := io["uid"]; uid != "" {
		out = append(out, uid)
	}
	if io["kind"] != "" && io["name"] != "" {
		// Some emitters (kubelet for Nodes) put the name in involvedObject.uid: index by name too.
		out = append(out, involvedNameKey(io["kind"], io["namespace"], io["name"]))
	}
	return out, nil
}

func involvedNameKey(kind, ns, name string) string { return "name:" + kind + "/" + ns + "/" + name }

func volumeKey(kind, ns, name string) string { return kind + "/" + ns + "/" + name }

type volRef struct {
	kind, name string
	optional   bool // the pod runs without it
}

// volumeRefsFromSpec reads the ConfigMaps, Secrets and PVCs a pod spec (unstructured) uses:
// mounted as volumes (projected ones included), read by its containers' environment
// (envFrom configMapRef/secretRef, env valueFrom configMapKeyRef/secretKeyRef; init and
// ephemeral containers too), and its imagePullSecrets.
func volumeRefsFromSpec(spec map[string]any) []volRef {
	if spec == nil {
		return nil
	}
	vols, _ := spec["volumes"].([]any)
	var out []volRef
	seen := map[[2]string]int{} // kind and name → its place in out
	add := func(kind string, m map[string]any, field string) {
		if m == nil {
			return
		}
		name, _ := m[field].(string)
		if name == "" {
			return
		}
		optional, _ := m["optional"].(bool)
		if i, ok := seen[[2]string{kind, name}]; ok {
			out[i].optional = out[i].optional && optional
			return
		}
		seen[[2]string{kind, name}] = len(out)
		out = append(out, volRef{kind, name, optional})
	}
	for _, v := range vols {
		vm, ok := v.(map[string]any)
		if !ok {
			continue
		}
		if m, ok := vm["configMap"].(map[string]any); ok {
			add("ConfigMap", m, "name")
		}
		if m, ok := vm["secret"].(map[string]any); ok {
			add("Secret", m, "secretName")
		}
		if m, ok := vm["persistentVolumeClaim"].(map[string]any); ok {
			add("PersistentVolumeClaim", m, "claimName")
		}
		if p, ok := vm["projected"].(map[string]any); ok {
			srcs, _ := p["sources"].([]any)
			for _, s := range srcs {
				sm, ok := s.(map[string]any)
				if !ok {
					continue
				}
				if m, ok := sm["configMap"].(map[string]any); ok {
					add("ConfigMap", m, "name")
				}
				if m, ok := sm["secret"].(map[string]any); ok {
					add("Secret", m, "name")
				}
			}
		}
	}
	for _, field := range []string{"initContainers", "containers", "ephemeralContainers"} {
		cs, _ := spec[field].([]any)
		for _, c := range cs {
			cm, ok := c.(map[string]any)
			if !ok {
				continue
			}
			froms, _ := cm["envFrom"].([]any)
			for _, f := range froms {
				fm, ok := f.(map[string]any)
				if !ok {
					continue
				}
				if m, ok := fm["configMapRef"].(map[string]any); ok {
					add("ConfigMap", m, "name")
				}
				if m, ok := fm["secretRef"].(map[string]any); ok {
					add("Secret", m, "name")
				}
			}
			envs, _ := cm["env"].([]any)
			for _, e := range envs {
				em, ok := e.(map[string]any)
				if !ok {
					continue
				}
				vf, ok := em["valueFrom"].(map[string]any)
				if !ok {
					continue
				}
				if m, ok := vf["configMapKeyRef"].(map[string]any); ok {
					add("ConfigMap", m, "name")
				}
				if m, ok := vf["secretKeyRef"].(map[string]any); ok {
					add("Secret", m, "name")
				}
			}
		}
	}
	pulls, _ := spec["imagePullSecrets"].([]any)
	for _, p := range pulls {
		if m, ok := p.(map[string]any); ok {
			add("Secret", m, "name")
		}
	}
	return out
}
