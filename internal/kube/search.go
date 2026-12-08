package kube

import (
	"context"
	"sort"
	"strings"

	ketuiv1 "ketui/gen/ketui/v1"
)

// defaultSearchLimit is used when SearchRequest.limit is 0 or negative.
const defaultSearchLimit = 50

// Match tiers, best first.
const (
	matchNone = iota
	matchSubsequence
	matchSubstring
	matchPrefix
	matchExact
)

// matchTier ranks how name matches q (both lower-case).
func matchTier(name, q string) int {
	switch {
	case name == q:
		return matchExact
	case strings.HasPrefix(name, q):
		return matchPrefix
	case strings.Contains(name, q):
		return matchSubstring
	case isSubsequence(name, q):
		return matchSubsequence
	}
	return matchNone
}

func isSubsequence(s, q string) bool {
	i := 0
	for j := 0; j < len(s) && i < len(q); j++ {
		if s[j] == q[i] {
			i++
		}
	}
	return i == len(q)
}

// Search matches names in the already-warm cache of a Context. It never starts informers: a cold
// Context, or a kind with no running informer, simply contributes nothing. Events are skipped
// (their names are derived from the involved object and would only add noise).
func (m *manager) Search(_ context.Context, req *ketuiv1.SearchRequest) ([]*ketuiv1.Summary, error) {
	cs, err := m.ctxState(req.GetContext())
	if err != nil {
		return nil, err
	}
	q := strings.ToLower(strings.TrimSpace(req.GetQuery()))
	if q == "" {
		return nil, nil
	}
	limit := int(req.GetLimit())
	if limit <= 0 {
		limit = defaultSearchLimit
	}
	scope := map[string]bool{}
	for _, ns := range req.GetNamespaces() {
		scope[ns] = true
	}

	type hit struct {
		s    *ketuiv1.Summary
		tier int
		name string
	}
	var hits []hit
	seen := map[string]bool{}
	for _, ci := range cs.allInformers() {
		if ci.key.gvr.Resource == "events" || ci.ki == nil {
			continue
		}
		namespaced := ci.ki.kind.GetNamespaced()
		for _, s := range ci.list() {
			ref := s.GetRef()
			if namespaced && len(scope) > 0 && !scope[ref.GetNamespace()] {
				continue
			}
			name := strings.ToLower(ref.GetName())
			tier := matchTier(name, q)
			if tier == matchNone || seen[ref.GetUid()] {
				continue
			}
			seen[ref.GetUid()] = true
			hits = append(hits, hit{s: s, tier: tier, name: name})
		}
	}
	sort.Slice(hits, func(i, j int) bool {
		a, b := hits[i], hits[j]
		if a.tier != b.tier {
			return a.tier > b.tier
		}
		if len(a.name) != len(b.name) {
			return len(a.name) < len(b.name)
		}
		if a.name != b.name {
			return a.name < b.name
		}
		ak, bk := a.s.GetRef().GetKind().GetKind(), b.s.GetRef().GetKind().GetKind()
		if ak != bk {
			return ak < bk
		}
		return a.s.GetRef().GetNamespace() < b.s.GetRef().GetNamespace()
	})
	if len(hits) > limit {
		hits = hits[:limit]
	}
	out := make([]*ketuiv1.Summary, len(hits))
	for i, h := range hits {
		out[i] = h.s
	}
	return out, nil
}
