package kube

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	clienttesting "k8s.io/client-go/testing"

	ketuiv1 "ketui/gen/ketui/v1"
)

// problemNow is the fake clock's start time.
var problemNow = time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)

func ago(d time.Duration) metav1.Time { return metav1.NewTime(problemNow.Add(-d)) }

func omAt(ns, name, uid string, age time.Duration) metav1.ObjectMeta {
	o := om(ns, name, uid)
	o.CreationTimestamp = ago(age)
	return o
}

func podWith(meta metav1.ObjectMeta, phase corev1.PodPhase, cs ...corev1.ContainerStatus) *corev1.Pod {
	p := runningPod(meta, "n1")
	p.Status.Phase = phase
	p.Status.ContainerStatuses = cs
	return p
}

func withReady(p *corev1.Pod, ready bool, since time.Duration) *corev1.Pod {
	st := corev1.ConditionTrue
	if !ready {
		st = corev1.ConditionFalse
	}
	p.Status.Conditions = append(p.Status.Conditions, corev1.PodCondition{Type: corev1.PodReady, Status: st, LastTransitionTime: ago(since), Message: "containers with unready status: [app]"})
	return p
}

func crashing(restarts int32, lastExit time.Duration, reason string) corev1.ContainerStatus {
	return corev1.ContainerStatus{
		Name: "app", RestartCount: restarts,
		State: corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: "CrashLoopBackOff", Message: "back-off 5m0s restarting failed container"}},
		LastTerminationState: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{
			ExitCode: 1, Reason: reason, FinishedAt: ago(lastExit)}},
	}
}

func runningCS(restarts int32, lastExit time.Duration, lastReason string) corev1.ContainerStatus {
	cs := corev1.ContainerStatus{Name: "app", Ready: true, RestartCount: restarts, State: corev1.ContainerState{Running: &corev1.ContainerStateRunning{}}}
	if restarts > 0 {
		cs.LastTerminationState = corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{ExitCode: 137, Reason: lastReason, FinishedAt: ago(lastExit)}}
	}
	return cs
}

func TestPodProblemRules(t *testing.T) {
	waitingCS := func(reason, msg string) corev1.ContainerStatus {
		return corev1.ContainerStatus{Name: "app", State: corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: reason, Message: msg}}}
	}
	oomPod := podWith(omAt("a", "p", "u", time.Hour), corev1.PodRunning, runningCS(3, 10*time.Minute, "OOMKilled"))
	oomPod.Spec.Containers[0].Resources.Limits = corev1.ResourceList{corev1.ResourceMemory: resource.MustParse("256Mi")}
	failed := podWith(omAt("a", "p", "u", time.Hour), corev1.PodFailed)
	failed.Status.Reason, failed.Status.Message = "Evicted", "The node was low on resource: memory."
	unsched := podWith(omAt("a", "p", "u", 10*time.Minute), corev1.PodPending)
	unsched.Status.Conditions = []corev1.PodCondition{{Type: corev1.PodScheduled, Status: corev1.ConditionFalse, Reason: "Unschedulable", Message: "0/3 nodes are available"}}
	deleting := podWith(omAt("a", "p", "u", time.Hour), corev1.PodRunning, crashing(4, time.Minute, "Error"))
	deleting.DeletionTimestamp = &metav1.Time{Time: problemNow}

	cases := []struct {
		name     string
		pod      *corev1.Pod
		severity ketuiv1.Health
		reason   string
		msg      string // substring
	}{
		{"healthy", withReady(podWith(omAt("a", "p", "u", time.Hour), corev1.PodRunning, runningCS(0, 0, "")), true, time.Hour), hUnknown, "", ""},
		{"succeeded", podWith(omAt("a", "p", "u", time.Hour), corev1.PodSucceeded), hUnknown, "", ""},
		{"terminating", deleting, hUnknown, "", ""},
		{"crashloop", podWith(omAt("a", "p", "u", time.Hour), corev1.PodRunning, crashing(7, time.Minute, "Error")), hError, "CrashLoopBackOff", "restarted 7×, last exit code 1 (Error)"},
		{"image pull", podWith(omAt("a", "p", "u", time.Minute), corev1.PodPending, waitingCS("ImagePullBackOff", `Back-off pulling image "x:bad"`)), hError, "ImagePullBackOff", "x:bad"},
		{"err image pull", podWith(omAt("a", "p", "u", time.Minute), corev1.PodPending, waitingCS("ErrImagePull", "")), hError, "ErrImagePull", ""},
		{"config error", podWith(omAt("a", "p", "u", time.Minute), corev1.PodPending, waitingCS("CreateContainerConfigError", `configmap "c" not found`)), hError, "CreateContainerConfigError", "configmap"},
		{"oom last state", oomPod, hError, "OOMKilled", "limit 256Mi"},
		{"old oom is only a restart", podWith(omAt("a", "p", "u", 5*time.Hour), corev1.PodRunning, runningCS(1, 3*time.Hour, "OOMKilled")), hUnknown, "", ""},
		{"failed evicted", failed, hError, "Evicted", "low on resource"},
		{"pending young", podWith(omAt("a", "p", "u", 4*time.Minute), corev1.PodPending), hUnknown, "", ""},
		{"pending old", podWith(omAt("a", "p", "u", 6*time.Minute), corev1.PodPending, waitingCS("ContainerCreating", "")), hWarning, "Pending", "ContainerCreating"},
		{"unschedulable", unsched, hWarning, "Unschedulable", "0/3 nodes"},
		{"not ready recently", withReady(podWith(omAt("a", "p", "u", time.Hour), corev1.PodRunning, runningCS(0, 0, "")), false, time.Minute), hUnknown, "", ""},
		{"not ready long", withReady(podWith(omAt("a", "p", "u", time.Hour), corev1.PodRunning, runningCS(0, 0, "")), false, 3*time.Minute), hWarning, "NotReady", "unready"},
		{"restarted recently", podWith(omAt("a", "p", "u", time.Hour), corev1.PodRunning, runningCS(2, 5*time.Minute, "Error")), hWarning, "Restarting", "restarted 2×"},
		{"restarted long ago", podWith(omAt("a", "p", "u", 5*time.Hour), corev1.PodRunning, runningCS(2, 20*time.Minute, "Error")), hUnknown, "", ""},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			f := podProblem(c.pod, problemNow)
			if c.severity == hUnknown {
				if f != nil {
					t.Fatalf("want no problem, got %+v", f)
				}
				return
			}
			if f == nil || f.severity != c.severity || f.reason != c.reason || !strings.Contains(f.message, c.msg) {
				t.Fatalf("want %v %s %q, got %+v", c.severity, c.reason, c.msg, f)
			}
		})
	}
}

func TestNodeJobPVCProblemRules(t *testing.T) {
	notReady := nodeObj("n1", "n1", false)
	notReady.Status.Conditions[0].LastTransitionTime = ago(time.Minute)
	pressure := nodeObj("n2", "n2", true)
	pressure.Status.Conditions = append(pressure.Status.Conditions, corev1.NodeCondition{Type: corev1.NodeDiskPressure, Status: corev1.ConditionTrue, Message: "disk full"})
	cordoned := nodeObj("n3", "n3", true)
	cordoned.Spec.Unschedulable = true
	cordoned.Spec.Taints = []corev1.Taint{{Key: corev1.TaintNodeUnschedulable, Effect: corev1.TaintEffectNoSchedule, TimeAdded: &metav1.Time{Time: problemNow.Add(-time.Hour)}}}

	if f := nodeProblem(notReady); f == nil || f.severity != hError || f.reason != "NotReady" {
		t.Errorf("not ready node: %+v", f)
	}
	if f := nodeProblem(pressure); f == nil || f.severity != hWarning || f.reason != "DiskPressure" || f.message != "disk full" {
		t.Errorf("pressure: %+v", f)
	}
	if f := nodeProblem(cordoned); f == nil || f.severity != hWarning || f.reason != "Unschedulable" || !f.since.Equal(problemNow.Add(-time.Hour)) {
		t.Errorf("cordoned: %+v", f)
	}
	if f := nodeProblem(nodeObj("ok", "ok", true)); f != nil {
		t.Errorf("healthy node: %+v", f)
	}

	j := job(om("a", "j", "j"))
	if f := jobProblem(j); f != nil {
		t.Errorf("running job: %+v", f)
	}
	j.Status.Conditions = []batchv1.JobCondition{{Type: batchv1.JobFailed, Status: corev1.ConditionTrue, Reason: "BackoffLimitExceeded", Message: "Job has reached the specified backoff limit"}}
	if f := jobProblem(j); f == nil || f.severity != hError || f.reason != "BackoffLimitExceeded" {
		t.Errorf("failed job: %+v", f)
	}

	if f := pvcProblem(pvc(omAt("a", "c", "c", time.Minute), corev1.ClaimPending, ""), problemNow); f != nil {
		t.Errorf("young pending pvc: %+v", f)
	}
	if f := pvcProblem(pvc(omAt("a", "c", "c", 3*time.Minute), corev1.ClaimPending, ""), problemNow); f == nil || f.severity != hWarning {
		t.Errorf("pending pvc: %+v", f)
	}
	if f := pvcProblem(pvc(omAt("a", "c", "c", time.Hour), corev1.ClaimLost, "pv-1"), problemNow); f == nil || f.severity != hError || !strings.Contains(f.message, "pv-1") {
		t.Errorf("lost pvc: %+v", f)
	}
}

// ---------- stream ----------

func nextProblems(t *testing.T, ch <-chan *ketuiv1.WatchProblemsResponse, clock *fakeClock) []*ketuiv1.Problem {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		select {
		case r, ok := <-ch:
			if !ok {
				t.Fatal("problems channel closed")
			}
			return r.Problems
		case <-time.After(20 * time.Millisecond):
			if clock != nil {
				clock.Advance(problemsDebounce)
			}
		}
	}
	t.Fatal("timed out waiting for problems")
	return nil
}

func expectNoProblems(t *testing.T, ch <-chan *ketuiv1.WatchProblemsResponse, d time.Duration) {
	t.Helper()
	select {
	case r := <-ch:
		t.Fatalf("unexpected problems update: %v", describeProblems(r.Problems))
	case <-time.After(d):
	}
}

func describeProblems(ps []*ketuiv1.Problem) []string {
	var out []string
	for _, p := range ps {
		r := p.GetSummary().GetRef()
		out = append(out, strings.Join([]string{p.Severity.String()[7:], r.GetKind().GetKind(), r.GetNamespace(), r.GetName(), p.Reason}, " "))
	}
	return out
}

func warningEvent(ns, name, reason, msg string, count int32, last time.Duration, involved corev1.ObjectReference) *corev1.Event {
	e := event(om(ns, name, "ev-"+name), corev1.EventTypeWarning, reason, involved)
	e.Message, e.Count, e.LastTimestamp = msg, count, ago(last)
	return e
}

func podRef(ns, name, uid string) corev1.ObjectReference {
	return corev1.ObjectReference{APIVersion: "v1", Kind: "Pod", Namespace: ns, Name: name, UID: types.UID(uid)}
}

func TestWatchProblemsStream(t *testing.T) {
	clock := newFakeClock()
	crash := podWith(omAt("a", "api-1", "pod-crash", time.Hour), corev1.PodRunning, crashing(9, 2*time.Minute, "Error"))
	other := podWith(omAt("b", "elsewhere", "pod-b", time.Hour), corev1.PodRunning, crashing(1, time.Minute, "Error"))
	pull := podWith(omAt("a", "pull-1", "pod-pull", 20*time.Minute), corev1.PodPending, corev1.ContainerStatus{Name: "app",
		State: corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: "ImagePullBackOff", Message: `Back-off pulling image "x:bad"`}}})
	nr := nodeObj("node-1", "node-1", false)
	nr.Status.Conditions[0].LastTransitionTime = ago(30 * time.Minute)
	e := newTestEnv(t, clock, Options{},
		crash, other, nr, pull,
		// The generic BackOff never wins; the pull error replaces the generic waiting message.
		warningEvent("a", "p1", "BackOff", `Back-off pulling image "x:bad"`, 30, time.Minute, podRef("a", "pull-1", "pod-pull")),
		warningEvent("a", "p2", "Failed", `Failed to pull image "x:bad": not found`, 6, 2*time.Minute, podRef("a", "pull-1", "pod-pull")),
		runningPod(omAt("a", "fine", "pod-fine", time.Hour), "n1"),
		deployment(omAt("a", "down", "dep-down", time.Hour), 2, 0),
		// Events: two collapse into the crashing pod (its own message is kept: it is not generic).
		warningEvent("a", "e1", "BackOff", "Back-off restarting failed container", 12, time.Minute, podRef("a", "api-1", "pod-crash")),
		warningEvent("a", "e2", "Unhealthy", "Liveness probe failed: HTTP probe failed with statuscode: 500 on /healthz", 4, 3*time.Minute, podRef("a", "api-1", "pod-crash")),
		// Two events of the same object+reason are grouped, counts summed.
		warningEvent("a", "e3", "FailedMount", "MountVolume.SetUp failed", 2, 5*time.Minute, podRef("a", "fine", "pod-fine")),
		warningEvent("a", "e4", "FailedMount", "MountVolume.SetUp failed for volume \"cfg\"", 3, 4*time.Minute, podRef("a", "fine", "pod-fine")),
		// An object not in the cache gets a minimal Summary.
		warningEvent("a", "e5", "FailedCreate", "quota exceeded", 1, 10*time.Minute, corev1.ObjectReference{APIVersion: "example.com/v1", Kind: "Gadget", Namespace: "a", Name: "g1", UID: "gadget-1"}),
		// Too old, Normal, and out of scope: ignored.
		warningEvent("a", "e6", "Old", "old", 1, 2*time.Hour, podRef("a", "fine", "pod-fine")),
		event(om("a", "e7", "ev-e7"), corev1.EventTypeNormal, "Pulled", podRef("a", "fine", "pod-fine")),
		warningEvent("b", "e8", "BackOff", "x", 1, time.Minute, podRef("b", "elsewhere", "pod-b")),
	)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	ch, err := e.m.WatchProblems(ctx, &ketuiv1.WatchProblemsRequest{Context: testCtx, Namespaces: []string{"a"}})
	if err != nil {
		t.Fatal(err)
	}
	ps := nextProblems(t, ch, nil)
	got := describeProblems(ps)
	// Errors first, then most recent first.
	want := []string{
		"ERROR Deployment a down Unavailable", // first seen now
		"ERROR Pod a api-1 CrashLoopBackOff",  // since: last crash 2m ago
		"ERROR Pod a pull-1 ImagePullBackOff", // created 20m ago
		"ERROR Node  node-1 NotReady",         // 30m ago (nodes ignore the scope)
		"WARNING Pod a fine FailedMount",      // 4m ago
		"WARNING Gadget a g1 FailedCreate",    // 10m ago
	}
	if strings.Join(got, "\n") != strings.Join(want, "\n") {
		t.Fatalf("got\n%s\nwant\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
	crashRow := ps[1]
	if crashRow.Count != 16 || crashRow.Message != "restarted 9×, last exit code 1 (Error)" {
		t.Errorf("crash row should carry the events' count and keep its own message: %d %q", crashRow.Count, crashRow.Message)
	}
	if crashRow.GetSummary().GetPod() == nil {
		t.Error("resource rows carry the cached Summary")
	}
	if pr := ps[2]; pr.Message != `Failed to pull image "x:bad": not found` || pr.Count != 36 {
		t.Errorf("image pull row: %d %q", pr.Count, pr.Message)
	}
	mount := ps[4]
	if mount.Count != 5 || mount.Message != `MountVolume.SetUp failed for volume "cfg"` || mount.GetSummary().GetPod() == nil {
		t.Errorf("grouped events: %d %q %v", mount.Count, mount.Message, mount.GetSummary())
	}
	if g := ps[5].GetSummary().GetRef(); g.GetContext() != testCtx || g.GetKind().GetGroup() != "example.com" || g.GetUid() != "gadget-1" {
		t.Errorf("minimal summary: %v", g)
	}

	// Nothing changes: the periodic re-evaluation sends nothing.
	clock.Advance(problemsTick + time.Second)
	expectNoProblems(t, ch, 150*time.Millisecond)

	// The crashing pod recovers: its row goes away; its events stay as their own rows.
	fixed := withReady(podWith(omAt("a", "api-1", "pod-crash", time.Hour), corev1.PodRunning, runningCS(9, 20*time.Minute, "Error")), true, 0)
	fixed.ResourceVersion = "2"
	e.update(t, fixed)
	got = describeProblems(nextProblems(t, ch, clock))
	if strings.Contains(strings.Join(got, "\n"), "CrashLoopBackOff") || !strings.Contains(strings.Join(got, "\n"), "WARNING Pod a api-1 Unhealthy") {
		t.Fatalf("after recovery: %v", got)
	}
}

func TestWatchProblemsWorkloadGrace(t *testing.T) {
	clock := newFakeClock()
	degraded := deployment(omAt("a", "web", "dep-web", time.Hour), 3, 2)
	stuck := deployment(omAt("a", "stuck", "dep-stuck", time.Hour), 2, 2)
	stuck.Status.Conditions = []appsv1.DeploymentCondition{{Type: appsv1.DeploymentProgressing, Status: corev1.ConditionFalse, Reason: "ProgressDeadlineExceeded", Message: "ReplicaSet has timed out progressing.", LastTransitionTime: ago(time.Minute)}}
	sts := &appsv1.StatefulSet{TypeMeta: metav1.TypeMeta{APIVersion: "apps/v1", Kind: "StatefulSet"}, ObjectMeta: omAt("a", "db", "sts-db", time.Hour),
		Spec: appsv1.StatefulSetSpec{Replicas: ptr32(1)}, Status: appsv1.StatefulSetStatus{ReadyReplicas: 0}}
	e := newTestEnv(t, clock, Options{}, degraded, stuck, sts)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	ch, err := e.m.WatchProblems(ctx, &ketuiv1.WatchProblemsRequest{Context: testCtx})
	if err != nil {
		t.Fatal(err)
	}
	got := describeProblems(nextProblems(t, ch, nil))
	want := "ERROR StatefulSet a db Unavailable\nWARNING Deployment a stuck ProgressDeadlineExceeded"
	if strings.Join(got, "\n") != want {
		t.Fatalf("got %v", got)
	}
	// After the grace period the degraded deployment shows up (the tick re-evaluates).
	clock.Advance(workloadDegradedGrace + problemsTick)
	got = describeProblems(nextProblems(t, ch, clock))
	if !strings.Contains(strings.Join(got, "\n"), "WARNING Deployment a web Degraded") {
		t.Fatalf("after grace: %v", got)
	}
}

func TestWatchProblemsUnknownContext(t *testing.T) {
	e := newTestEnv(t, newFakeClock(), Options{})
	if _, err := e.m.WatchProblems(context.Background(), &ketuiv1.WatchProblemsRequest{Context: "nope"}); err == nil {
		t.Fatal("want an error")
	}
}

func ptr32(v int32) *int32 { return &v }

func TestWatchProblemsWaitsForAnUnreachableCluster(t *testing.T) {
	crash := podWith(omAt("a", "api-1", "pod-crash", time.Hour), corev1.PodRunning, crashing(3, time.Minute, "Error"))

	// A kind that can never be listed (forbidden) does not hold the list back.
	e := newTestEnv(t, newFakeClock(), Options{}, crash)
	e.fc.dyn.PrependReactor("list", "jobs", func(clienttesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewForbidden(schema.GroupResource{Group: "batch", Resource: "jobs"}, "", errors.New("rbac says no"))
	})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	ch, err := e.m.WatchProblems(ctx, &ketuiv1.WatchProblemsRequest{Context: testCtx})
	if err != nil {
		t.Fatal(err)
	}
	if got := describeProblems(nextProblems(t, ch, nil)); len(got) != 1 || got[0] != "ERROR Pod a api-1 CrashLoopBackOff" {
		t.Fatalf("got %v", got)
	}

	// Expired credentials: an empty "no problems" would be a lie, so nothing is sent.
	e2 := newTestEnv(t, newFakeClock(), Options{}, crash)
	e2.fc.dyn.PrependReactor("list", "nodes", func(clienttesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewUnauthorized("token expired")
	})
	ch2, err := e2.m.WatchProblems(ctx, &ketuiv1.WatchProblemsRequest{Context: testCtx})
	if err != nil {
		t.Fatal(err)
	}
	expectNoProblems(t, ch2, 400*time.Millisecond)
}
