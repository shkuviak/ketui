package kube

import (
	"context"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"

	"google.golang.org/protobuf/proto"
	appsv1 "k8s.io/api/apps/v1"
	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"

	ketuiv1 "ketui/gen/ketui/v1"
)

// Problem rule thresholds (see technical-specs §6.6).
const (
	problemsDebounce      = 500 * time.Millisecond // minimum gap between two sends caused by changes
	problemsTick          = 15 * time.Second       // re-evaluation for time-based rules (thresholds, event window)
	podPendingGrace       = 5 * time.Minute
	podNotReadyGrace      = 2 * time.Minute
	podRestartWindow      = 15 * time.Minute
	podOOMWindow          = 60 * time.Minute
	workloadDegradedGrace = 5 * time.Minute
	pvcPendingGrace       = 2 * time.Minute
	problemEventWindow    = 60 * time.Minute
	problemMemTTL         = 2 * time.Hour // a degraded-since entry not refreshed for this long is dropped
)

// problemGVRs are the kinds with resource rules. All are core kinds, so they are running while
// the Context is warm.
var problemGVRs = []schema.GroupVersionResource{
	gvrPods, gvrDeployments, gvrStatefulSet, gvrDaemonSets, gvrJobs, gvrPVCs, gvrNodes,
}

// Container waiting reasons that make a Pod an ERROR Problem.
var podErrorWaiting = map[string]bool{
	"CrashLoopBackOff": true, "ImagePullBackOff": true, "ErrImagePull": true, "ErrImageNeverPull": true,
	"InvalidImageName": true, "CreateContainerConfigError": true, "CreateContainerError": true,
	"RunContainerError": true,
}

// genericEventReasons carry no more detail than the resource's own state, so they never replace
// a resource Problem's message.
var genericEventReasons = map[string]bool{"BackOff": true}

// finding is the result of one resource rule.
type finding struct {
	severity ketuiv1.Health
	reason   string
	message  string
	since    time.Time
	weak     bool // message is synthetic, generic or empty: a Warning event's message replaces it
}

// ---------- stream ----------

func (m *manager) WatchProblems(ctx context.Context, req *ketuiv1.WatchProblemsRequest) (<-chan *ketuiv1.WatchProblemsResponse, error) {
	cs, err := m.ctxState(req.GetContext())
	if err != nil {
		return nil, err
	}
	if err := cs.acquire(); err != nil {
		return nil, err
	}
	p := &problemStream{
		m: m, cs: cs, ctx: ctx,
		out:    make(chan *ketuiv1.WatchProblemsResponse, 4),
		leases: newLeaseSet(cs),
		scope:  map[string]bool{},
		signal: make(chan struct{}, 1),
		flush:  make(chan struct{}, 1),
	}
	for _, ns := range req.GetNamespaces() {
		if ns != "" {
			p.scope[ns] = true
		}
	}
	p.namespaces = req.GetNamespaces()
	go p.run()
	return p.out, nil
}

type problemStream struct {
	m          *manager
	cs         *ctxState
	ctx        context.Context
	out        chan *ketuiv1.WatchProblemsResponse
	leases     *leaseSet // events informers
	namespaces []string
	scope      map[string]bool // empty = all namespaces

	signal chan struct{} // something changed
	flush  chan struct{} // the debounce timer fired
	mu     sync.Mutex
	timer  Timer
	tick   Timer
	ended  bool

	last *ketuiv1.WatchProblemsResponse // nil until the first send
}

func (p *problemStream) poke() {
	select {
	case p.signal <- struct{}{}:
	default:
	}
}

func (p *problemStream) run() {
	var unsub func()
	defer func() {
		if unsub != nil {
			unsub()
		}
		p.mu.Lock()
		p.ended = true
		if p.timer != nil {
			p.timer.Stop()
		}
		if p.tick != nil {
			p.tick.Stop()
		}
		p.mu.Unlock()
		p.leases.releaseAll()
		p.cs.release()
		close(p.out)
	}()
	if !p.cs.waitLargeDecided(p.ctx.Done()) {
		return
	}
	relevant := map[schema.GroupVersionResource]bool{gvrEvents: true}
	for _, g := range problemGVRs {
		relevant[g] = true
	}
	unsub = p.cs.subscribe(func(c change) {
		if relevant[c.key.gvr] {
			p.poke()
		}
	})
	for _, k := range p.cs.eventKeys(p.namespaces) {
		p.leases.addFixed(p.cs.acquireKey(k))
	}
	p.scheduleTick()

	if !p.trySend() {
		return
	}
	for {
		select {
		case <-p.ctx.Done():
			return
		case <-p.cs.done:
			return
		case <-p.signal:
			if p.last == nil {
				if !p.trySend() {
					return
				}
				continue
			}
			p.mu.Lock()
			if p.timer == nil {
				p.timer = p.m.clock.AfterFunc(problemsDebounce, func() {
					select {
					case p.flush <- struct{}{}:
					default:
					}
				})
			}
			p.mu.Unlock()
		case <-p.flush:
			p.mu.Lock()
			p.timer = nil
			p.mu.Unlock()
			if !p.trySend() {
				return
			}
		}
	}
}

// scheduleTick re-evaluates periodically: thresholds are crossed and events age out without
// any object changing.
func (p *problemStream) scheduleTick() {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.ended {
		return
	}
	p.tick = p.m.clock.AfterFunc(problemsTick, func() {
		p.poke()
		p.scheduleTick()
	})
}

// ready reports whether every informer the rules read has its initial list, or can never get
// it (forbidden, not found). An unreachable cluster or expired credentials are waited out: an
// empty list would claim "no problems" while nothing is known.
func (p *problemStream) ready() bool {
	var cis []*cachedInformer
	for _, g := range problemGVRs {
		if ci := p.cs.informer(informerKey{gvr: g}); ci != nil { // it may not have started yet
			cis = append(cis, ci)
		}
	}
	cis = append(cis, p.leases.all()...)
	for _, ci := range cis {
		if ci.isSynced() {
			continue
		}
		st := ci.getStatus()
		if st == nil || (st.Code != ketuiv1.StreamStatus_CODE_FORBIDDEN && st.Code != ketuiv1.StreamStatus_CODE_NOT_FOUND) {
			return false
		}
	}
	return true
}

// trySend computes the list and sends it when it changed. It returns false when the stream ended.
func (p *problemStream) trySend() bool {
	if !p.ready() {
		return true
	}
	resp := &ketuiv1.WatchProblemsResponse{Problems: p.compute(p.m.clock.Now())}
	if p.last != nil && proto.Equal(resp, p.last) {
		return true
	}
	select {
	case p.out <- resp:
		p.last = resp
		return true
	case <-p.ctx.Done():
		return false
	}
}

func (p *problemStream) inScope(ns string) bool {
	return len(p.scope) == 0 || ns == "" || p.scope[ns]
}

// ---------- evaluation ----------

type problemRow struct {
	p        *ketuiv1.Problem
	weak     bool
	evCount  int32
	merged   bool
	evLatest time.Time
}

type eventGroup struct {
	involved *ketuiv1.ResourceRef
	reason   string
	message  string
	last     time.Time
	count    int32
}

func objKey(kind, ns, name string) string { return kind + "/" + ns + "/" + name }

// compute evaluates every rule over the warm cache and returns the ranked list.
func (p *problemStream) compute(now time.Time) []*ketuiv1.Problem {
	byUID := map[string]*problemRow{}
	byName := map[string]*problemRow{}
	var rows []*problemRow

	for _, gvr := range problemGVRs {
		for _, ci := range p.cs.informersFor(gvr) {
			if ci.informer == nil {
				continue
			}
			for _, obj := range ci.informer.GetStore().List() {
				u, ok := obj.(*unstructured.Unstructured)
				if !ok {
					continue
				}
				if gvr != gvrNodes && !p.inScope(u.GetNamespace()) {
					continue
				}
				f := p.evaluate(gvr, u, now)
				if f == nil {
					continue
				}
				sum := ci.summaryOf(obj)
				if sum == nil {
					continue
				}
				r := &problemRow{p: &ketuiv1.Problem{
					Summary: sum, Severity: f.severity, Reason: f.reason, Message: f.message,
					Since: tsOfTime(f.since), Count: 1,
				}, weak: f.weak}
				rows = append(rows, r)
				byUID[string(u.GetUID())] = r
				byName[objKey(u.GetKind(), u.GetNamespace(), u.GetName())] = r
			}
		}
	}

	// Warning events of the last hour, grouped per involved object and reason.
	groups := map[string]*eventGroup{}
	for _, ci := range p.leases.all() {
		for _, s := range ci.list() {
			ev := s.GetEvent()
			if ev == nil || ev.GetType() != corev1.EventTypeWarning {
				continue
			}
			inv := ev.GetInvolved()
			if !p.inScope(s.GetRef().GetNamespace()) && inv.GetNamespace() != "" {
				continue
			}
			last := ev.GetLastSeen().AsTime()
			if ev.GetLastSeen() == nil || now.Sub(last) > problemEventWindow {
				continue
			}
			id := inv.GetUid()
			if id == "" {
				id = objKey(inv.GetKind().GetKind(), inv.GetNamespace(), inv.GetName())
			}
			key := id + "|" + ev.GetReason()
			g := groups[key]
			if g == nil {
				g = &eventGroup{involved: inv, reason: ev.GetReason()}
				groups[key] = g
			}
			g.count += max(ev.GetCount(), 1)
			if !last.Before(g.last) {
				g.last, g.message = last, ev.GetMessage()
			}
		}
	}
	// Oldest first, so the latest event wins a message upgrade.
	glist := make([]*eventGroup, 0, len(groups))
	for _, g := range groups {
		glist = append(glist, g)
	}
	sort.Slice(glist, func(i, j int) bool {
		if !glist[i].last.Equal(glist[j].last) {
			return glist[i].last.Before(glist[j].last)
		}
		return glist[i].reason < glist[j].reason
	})
	for _, g := range glist {
		inv := g.involved
		r := byUID[inv.GetUid()]
		if r == nil || inv.GetUid() == "" {
			if r2 := byName[objKey(inv.GetKind().GetKind(), inv.GetNamespace(), inv.GetName())]; r2 != nil {
				r = r2
			}
		}
		if r != nil {
			// The resource row wins; the events add their count and maybe a better message.
			r.evCount += g.count
			r.merged = true
			if g.message != "" && !genericEventReasons[g.reason] && r.weak {
				r.p.Message = g.message
				r.weak = false
			}
			continue
		}
		rows = append(rows, &problemRow{p: &ketuiv1.Problem{
			Summary:  p.involvedSummary(inv),
			Severity: hWarning, Reason: g.reason, Message: g.message,
			Since: tsOfTime(g.last), Count: g.count,
		}})
	}

	out := make([]*ketuiv1.Problem, 0, len(rows))
	for _, r := range rows {
		if r.merged && r.evCount > 1 {
			r.p.Count = r.evCount
		}
		out = append(out, r.p)
	}
	rankProblems(out)
	return out
}

// involvedSummary is the cached Summary of an event's involved object, or a minimal one.
func (p *problemStream) involvedSummary(inv *ketuiv1.ResourceRef) *ketuiv1.Summary {
	gvk := schema.GroupVersionKind{Group: inv.GetKind().GetGroup(), Version: inv.GetKind().GetVersion(), Kind: inv.GetKind().GetKind()}
	var gvr schema.GroupVersionResource
	if ki := builtinByGVK(gvk); ki != nil {
		gvr = ki.gvr
	} else {
		for _, ki := range p.cs.cachedKinds() {
			if ki.gvk.Group == gvk.Group && ki.gvk.Kind == gvk.Kind {
				gvr = ki.gvr
				break
			}
		}
	}
	if !gvr.Empty() {
		if n, ok := p.cs.findObject(gvr, inv.GetNamespace(), inv.GetName(), inv.GetUid()); ok {
			return n.sum
		}
	}
	return &ketuiv1.Summary{Ref: &ketuiv1.ResourceRef{
		Context:   p.cs.name,
		Kind:      &ketuiv1.KindRef{Group: gvk.Group, Version: gvk.Version, Kind: gvk.Kind},
		Namespace: inv.GetNamespace(), Name: inv.GetName(), Uid: inv.GetUid(),
	}}
}

// rankProblems sorts by severity (worst first), then most recent first, then identity.
func rankProblems(ps []*ketuiv1.Problem) {
	sort.SliceStable(ps, func(i, j int) bool {
		a, b := ps[i], ps[j]
		if sa, sb := severity(a.Severity), severity(b.Severity); sa != sb {
			return sa > sb
		}
		ta, tb := a.GetSince().AsTime(), b.GetSince().AsTime()
		if a.GetSince() == nil {
			ta = time.Time{}
		}
		if b.GetSince() == nil {
			tb = time.Time{}
		}
		if !ta.Equal(tb) {
			return ta.After(tb)
		}
		ra, rb := a.GetSummary().GetRef(), b.GetSummary().GetRef()
		if ka, kb := ra.GetKind().GetKind(), rb.GetKind().GetKind(); ka != kb {
			return ka < kb
		}
		if ra.GetNamespace() != rb.GetNamespace() {
			return ra.GetNamespace() < rb.GetNamespace()
		}
		if ra.GetName() != rb.GetName() {
			return ra.GetName() < rb.GetName()
		}
		return a.Reason < b.Reason
	})
}

func (p *problemStream) evaluate(gvr schema.GroupVersionResource, u *unstructured.Unstructured, now time.Time) *finding {
	switch gvr {
	case gvrPods:
		if o, err := fromUnstructured[corev1.Pod](u); err == nil {
			return podProblem(o, now)
		}
	case gvrDeployments:
		if o, err := fromUnstructured[appsv1.Deployment](u); err == nil {
			return p.deploymentProblem(o, now)
		}
	case gvrStatefulSet:
		if o, err := fromUnstructured[appsv1.StatefulSet](u); err == nil {
			return p.degraded(string(o.UID), replicasOr1(o.Spec.Replicas), o.Status.ReadyReplicas, time.Time{}, now)
		}
	case gvrDaemonSets:
		if o, err := fromUnstructured[appsv1.DaemonSet](u); err == nil {
			return p.degraded(string(o.UID), o.Status.DesiredNumberScheduled, o.Status.NumberReady, time.Time{}, now)
		}
	case gvrJobs:
		if o, err := fromUnstructured[batchv1.Job](u); err == nil {
			return jobProblem(o)
		}
	case gvrPVCs:
		if o, err := fromUnstructured[corev1.PersistentVolumeClaim](u); err == nil {
			return pvcProblem(o, now)
		}
	case gvrNodes:
		if o, err := fromUnstructured[corev1.Node](u); err == nil {
			return nodeProblem(o)
		}
	}
	return nil
}

// ---------- rules ----------

func podCondition(pod *corev1.Pod, t corev1.PodConditionType) *corev1.PodCondition {
	for i := range pod.Status.Conditions {
		if pod.Status.Conditions[i].Type == t {
			return &pod.Status.Conditions[i]
		}
	}
	return nil
}

func latest(ts ...time.Time) time.Time {
	var out time.Time
	for _, t := range ts {
		if t.After(out) {
			out = t
		}
	}
	return out
}

func memoryLimit(pod *corev1.Pod, container string) string {
	for _, c := range pod.Spec.Containers {
		if c.Name == container {
			if q, ok := c.Resources.Limits[corev1.ResourceMemory]; ok {
				return q.String()
			}
		}
	}
	return ""
}

func podProblem(pod *corev1.Pod, now time.Time) *finding {
	if pod.DeletionTimestamp != nil || pod.Status.Phase == corev1.PodSucceeded {
		return nil
	}
	created := pod.CreationTimestamp.Time
	notReadySince := created
	if c := podCondition(pod, corev1.PodReady); c != nil && c.Status != corev1.ConditionTrue && !c.LastTransitionTime.IsZero() {
		notReadySince = c.LastTransitionTime.Time
	}

	if pod.Status.Phase == corev1.PodFailed {
		reason := firstNonEmpty(pod.Status.Reason, "Failed")
		since := notReadySince
		for _, cs := range pod.Status.ContainerStatuses {
			if t := cs.State.Terminated; t != nil {
				since = latest(since, t.FinishedAt.Time)
			}
		}
		return &finding{severity: hError, reason: reason, message: strings.TrimSpace(pod.Status.Message), since: since, weak: pod.Status.Message == ""}
	}

	statuses := append(append([]corev1.ContainerStatus{}, pod.Status.InitContainerStatuses...), pod.Status.ContainerStatuses...)
	multi := len(statuses) > 1
	label := func(name, msg string) string {
		if multi && msg != "" {
			return name + ": " + msg
		}
		return msg
	}

	// Errors: a container stuck waiting for a broken reason, or killed for memory.
	for _, cs := range statuses {
		w := cs.State.Waiting
		if w == nil || !podErrorWaiting[w.Reason] {
			continue
		}
		msg := strings.TrimSpace(w.Message)
		since := notReadySince
		if w.Reason == "CrashLoopBackOff" {
			if t := cs.LastTerminationState.Terminated; t != nil {
				since = latest(since, t.FinishedAt.Time)
				msg = fmt.Sprintf("restarted %d×, last exit code %d", cs.RestartCount, t.ExitCode)
				if t.Reason != "" {
					msg += " (" + t.Reason + ")"
				}
			}
		}
		// Image pull back-offs only say "Back-off pulling image": the pull error is in the events.
		weak := msg == "" || w.Reason == "ImagePullBackOff" || w.Reason == "ErrImagePull"
		return &finding{severity: hError, reason: w.Reason, message: label(cs.Name, msg), since: since, weak: weak}
	}
	for _, cs := range statuses {
		t := cs.State.Terminated
		oom := t != nil && t.Reason == "OOMKilled"
		if !oom {
			if lt := cs.LastTerminationState.Terminated; lt != nil && lt.Reason == "OOMKilled" && now.Sub(lt.FinishedAt.Time) <= podOOMWindow {
				t, oom = lt, true
			}
		}
		if !oom {
			continue
		}
		msg := fmt.Sprintf("out of memory, restarted %d×", cs.RestartCount)
		if lim := memoryLimit(pod, cs.Name); lim != "" {
			msg = fmt.Sprintf("out of memory (limit %s), restarted %d×", lim, cs.RestartCount)
		}
		return &finding{severity: hError, reason: "OOMKilled", message: label(cs.Name, msg), since: t.FinishedAt.Time}
	}

	// Warnings.
	if pod.Status.Phase == corev1.PodPending && now.Sub(created) > podPendingGrace {
		if c := podCondition(pod, corev1.PodScheduled); c != nil && c.Status == corev1.ConditionFalse {
			return &finding{severity: hWarning, reason: firstNonEmpty(c.Reason, "Unschedulable"), message: strings.TrimSpace(c.Message), since: created, weak: c.Message == ""}
		}
		msg := ""
		for _, cs := range statuses {
			if w := cs.State.Waiting; w != nil && w.Reason != "" {
				msg = label(cs.Name, "waiting: "+w.Reason)
				break
			}
		}
		return &finding{severity: hWarning, reason: "Pending", message: msg, since: created, weak: true}
	}
	var restarted *corev1.ContainerStatus
	for i := range statuses {
		cs := &statuses[i]
		if lt := cs.LastTerminationState.Terminated; cs.RestartCount > 0 && lt != nil && now.Sub(lt.FinishedAt.Time) <= podRestartWindow {
			if restarted == nil || lt.FinishedAt.After(restarted.LastTerminationState.Terminated.FinishedAt.Time) {
				restarted = cs
			}
		}
	}
	if restarted != nil {
		lt := restarted.LastTerminationState.Terminated
		msg := fmt.Sprintf("restarted %d×, last exit code %d", restarted.RestartCount, lt.ExitCode)
		if lt.Reason != "" {
			msg += " (" + lt.Reason + ")"
		}
		return &finding{severity: hWarning, reason: "Restarting", message: label(restarted.Name, msg), since: lt.FinishedAt.Time}
	}
	if pod.Status.Phase == corev1.PodRunning {
		if c := podCondition(pod, corev1.PodReady); c != nil && c.Status != corev1.ConditionTrue && now.Sub(notReadySince) > podNotReadyGrace {
			return &finding{severity: hWarning, reason: "NotReady", message: strings.TrimSpace(c.Message), since: notReadySince, weak: true}
		}
	}
	return nil
}

type problemMemKey struct {
	cs  *ctxState
	uid string
}

type problemMemEntry struct {
	since, touched time.Time
}

// degradedSince remembers when a workload was first seen degraded (estimate: the given hint, or
// now). Entries are dropped when the workload recovers or after problemMemTTL without a refresh.
func (p *problemStream) degradedSince(uid string, hint, now time.Time) time.Time {
	key := problemMemKey{p.cs, uid}
	since := now
	if !hint.IsZero() && hint.Before(now) {
		since = hint
	}
	if v, ok := p.m.problemMem.Load(key); ok {
		e := v.(problemMemEntry)
		if now.Sub(e.touched) <= problemMemTTL && e.since.Before(since) {
			since = e.since
		}
	}
	p.m.problemMem.Store(key, problemMemEntry{since: since, touched: now})
	return since
}

func (p *problemStream) recovered(uid string) { p.m.problemMem.Delete(problemMemKey{p.cs, uid}) }

// degraded implements the shared workload rules: 0 ready → ERROR at once, fewer ready than
// desired → WARNING after workloadDegradedGrace.
func (p *problemStream) degraded(uid string, desired, ready int32, hint, now time.Time) *finding {
	if desired <= 0 || ready >= desired {
		p.recovered(uid)
		return nil
	}
	since := p.degradedSince(uid, hint, now)
	msg := fmt.Sprintf("%d/%d replicas ready", ready, desired)
	if ready == 0 {
		return &finding{severity: hError, reason: "Unavailable", message: msg, since: since, weak: true}
	}
	if now.Sub(since) <= workloadDegradedGrace {
		return nil
	}
	return &finding{severity: hWarning, reason: "Degraded", message: msg, since: since, weak: true}
}

func (p *problemStream) deploymentProblem(o *appsv1.Deployment, now time.Time) *finding {
	var hint time.Time
	var stuck *appsv1.DeploymentCondition
	for i := range o.Status.Conditions {
		c := &o.Status.Conditions[i]
		switch {
		case c.Type == appsv1.DeploymentAvailable && c.Status == corev1.ConditionFalse:
			hint = c.LastTransitionTime.Time
		case c.Type == appsv1.DeploymentProgressing && c.Reason == "ProgressDeadlineExceeded":
			stuck = c
		}
	}
	f := p.degraded(string(o.UID), replicasOr1(o.Spec.Replicas), o.Status.ReadyReplicas, hint, now)
	if f != nil && f.severity == hError {
		return f
	}
	if stuck != nil {
		return &finding{severity: hWarning, reason: "ProgressDeadlineExceeded", message: strings.TrimSpace(stuck.Message), since: stuck.LastTransitionTime.Time, weak: stuck.Message == ""}
	}
	return f
}

func jobProblem(o *batchv1.Job) *finding {
	for _, c := range o.Status.Conditions {
		if c.Type == batchv1.JobFailed && c.Status == corev1.ConditionTrue {
			return &finding{severity: hError, reason: firstNonEmpty(c.Reason, "Failed"), message: strings.TrimSpace(c.Message), since: c.LastTransitionTime.Time, weak: c.Message == ""}
		}
	}
	return nil
}

func pvcProblem(o *corev1.PersistentVolumeClaim, now time.Time) *finding {
	switch o.Status.Phase {
	case corev1.ClaimLost:
		msg := "the bound volume is gone"
		if o.Spec.VolumeName != "" {
			msg = fmt.Sprintf("volume %s is gone", o.Spec.VolumeName)
		}
		return &finding{severity: hError, reason: "Lost", message: msg, since: o.CreationTimestamp.Time, weak: true}
	case corev1.ClaimPending:
		if now.Sub(o.CreationTimestamp.Time) > pvcPendingGrace {
			return &finding{severity: hWarning, reason: "Pending", message: "not bound to a volume", since: o.CreationTimestamp.Time, weak: true}
		}
	}
	return nil
}

func nodeProblem(o *corev1.Node) *finding {
	var warn *finding
	for _, c := range o.Status.Conditions {
		switch c.Type {
		case corev1.NodeReady:
			if c.Status != corev1.ConditionTrue {
				return &finding{severity: hError, reason: "NotReady", message: strings.TrimSpace(c.Message), since: c.LastTransitionTime.Time, weak: c.Message == ""}
			}
		case corev1.NodeMemoryPressure, corev1.NodeDiskPressure, corev1.NodePIDPressure, corev1.NodeNetworkUnavailable:
			if c.Status == corev1.ConditionTrue && warn == nil {
				warn = &finding{severity: hWarning, reason: string(c.Type), message: strings.TrimSpace(c.Message), since: c.LastTransitionTime.Time, weak: c.Message == ""}
			}
		}
	}
	if warn != nil {
		return warn
	}
	if o.Spec.Unschedulable {
		since := o.CreationTimestamp.Time
		for _, t := range o.Spec.Taints {
			if t.Key == corev1.TaintNodeUnschedulable && t.TimeAdded != nil {
				since = t.TimeAdded.Time
			}
		}
		return &finding{severity: hWarning, reason: "Unschedulable", message: "node is cordoned", since: since, weak: true}
	}
	return nil
}
