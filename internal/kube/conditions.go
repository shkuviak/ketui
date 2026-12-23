package kube

// condition is one entry of a `status.conditions` list, as every API writes them.
type condition struct{ status, reason string }

// conditions are the conditions of an untyped object, by type.
type conditions map[string]condition

// conditionsAt reads the conditions at a path of an object.
func conditionsAt(obj map[string]any, path ...string) conditions {
	out := conditions{}
	for _, m := range mapsAt(obj, path...) {
		var c condition
		typ, _ := m["type"].(string)
		c.status, _ = m["status"].(string)
		c.reason, _ = m["reason"].(string)
		out[typ] = c
	}
	return out
}

// is reports whether there is a condition of that type with that status ("True", "False").
func (cs conditions) is(typ, status string) bool {
	c, ok := cs[typ]
	return ok && c.status == status
}

// failed is the reason of the first of some conditions that is False.
func (cs conditions) failed(types ...string) (reason string, ok bool) {
	for _, t := range types {
		if cs.is(t, "False") {
			return firstNonEmpty(cs[t].reason, "Not"+t), true
		}
	}
	return "", false
}
