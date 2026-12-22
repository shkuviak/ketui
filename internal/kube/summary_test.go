package kube

import (
	"context"
	"testing"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/util/intstr"

	ketuiv1 "ketui/gen/ketui/v1"
)

func sumOf(t *testing.T, obj runtime.Object) *ketuiv1.Summary {
	t.Helper()
	u := mustUnstructured(t, obj)
	ki := builtinByGVK(u.GroupVersionKind())
	if ki == nil {
		t.Fatalf("no builtin for %v", u.GroupVersionKind())
	}
	s, err := summarize("ctx", ki, u)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func checkHealth(t *testing.T, s *ketuiv1.Summary, h ketuiv1.Health, status string) {
	t.Helper()
	if s.Health != h || s.Status != status {
		t.Errorf("%s: got health=%v status=%q, want %v %q", s.GetRef().GetName(), s.Health, s.Status, h, status)
	}
}

func waiting(reason string) corev1.ContainerState {
	return corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: reason}}
}

func TestPodSummary(t *testing.T) {
	base := func() *corev1.Pod { return runningPod(om("ns", "p", "u1"), "node-1") }

	t.Run("running ready", func(t *testing.T) {
		p := base()
		p.Spec.Volumes = []corev1.Volume{
			{Name: "a", VolumeSource: corev1.VolumeSource{ConfigMap: &corev1.ConfigMapVolumeSource{LocalObjectReference: corev1.LocalObjectReference{Name: "cm"}}}},
			{Name: "b", VolumeSource: corev1.VolumeSource{Secret: &corev1.SecretVolumeSource{SecretName: "sec"}}},
			{Name: "c", VolumeSource: corev1.VolumeSource{PersistentVolumeClaim: &corev1.PersistentVolumeClaimVolumeSource{ClaimName: "data"}}},
		}
		p.Spec.Containers[0].Resources = corev1.ResourceRequirements{
			Requests: corev1.ResourceList{corev1.ResourceCPU: resource.MustParse("250m"), corev1.ResourceMemory: resource.MustParse("64Mi")},
			Limits:   corev1.ResourceList{corev1.ResourceCPU: resource.MustParse("1")},
		}
		s := sumOf(t, p)
		checkHealth(t, s, hOK, "Running")
		want := map[string]string{"ready": "1/1", "status": "Running", "restarts": "0", "node": "node-1", "ip": "10.0.0.1", "age": "2025-06-01T12:00:00Z"}
		for k, v := range want {
			if s.Fields[k] != v {
				t.Errorf("field %s = %q, want %q", k, s.Fields[k], v)
			}
		}
		d := s.GetPod()
		if d == nil || d.NodeName != "node-1" || len(d.Volumes) != 3 || d.Requests.CpuMillis != 250 || d.Requests.MemoryBytes != 64<<20 || d.Limits.CpuMillis != 1000 {
			t.Errorf("bad detail: %v", d)
		}
		for _, v := range d.Volumes {
			if v.Namespace != "ns" {
				t.Errorf("volume %s/%s namespace = %q, want ns", v.Kind, v.Name, v.Namespace)
			}
		}
		if d.Containers[0].State != "running" || d.Containers[0].Image != "nginx" {
			t.Errorf("bad container: %v", d.Containers[0])
		}
	})
	t.Run("crashloop", func(t *testing.T) {
		p := base()
		p.Status.ContainerStatuses[0] = corev1.ContainerStatus{Name: "app", State: waiting("CrashLoopBackOff"), RestartCount: 2}
		checkHealth(t, sumOf(t, p), hError, "CrashLoopBackOff")
	})
	t.Run("image pull", func(t *testing.T) {
		p := base()
		p.Status.Phase = corev1.PodPending
		p.Status.ContainerStatuses[0] = corev1.ContainerStatus{Name: "app", State: waiting("ErrImagePull")}
		checkHealth(t, sumOf(t, p), hError, "ErrImagePull")
	})
	t.Run("oomkilled", func(t *testing.T) {
		p := base()
		p.Status.ContainerStatuses[0] = corev1.ContainerStatus{Name: "app", State: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{Reason: "OOMKilled", ExitCode: 137}}}
		checkHealth(t, sumOf(t, p), hError, "OOMKilled")
	})
	t.Run("container creating", func(t *testing.T) {
		p := base()
		p.Status.Phase = corev1.PodPending
		p.Status.ContainerStatuses[0] = corev1.ContainerStatus{Name: "app", State: waiting("ContainerCreating")}
		checkHealth(t, sumOf(t, p), hProgressing, "ContainerCreating")
	})
	t.Run("pending unscheduled", func(t *testing.T) {
		p := base()
		p.Status = corev1.PodStatus{Phase: corev1.PodPending}
		s := sumOf(t, p)
		checkHealth(t, s, hProgressing, "Pending")
		if s.Fields["ready"] != "0/1" {
			t.Errorf("ready = %q", s.Fields["ready"])
		}
	})
	t.Run("running not ready", func(t *testing.T) {
		p := base()
		p.Status.ContainerStatuses[0].Ready = false
		checkHealth(t, sumOf(t, p), hProgressing, "Running")
	})
	t.Run("succeeded", func(t *testing.T) {
		p := base()
		p.Status.Phase = corev1.PodSucceeded
		checkHealth(t, sumOf(t, p), hOK, "Completed")
	})
	t.Run("failed", func(t *testing.T) {
		p := base()
		p.Status.Phase = corev1.PodFailed
		p.Status.Reason = "Evicted"
		checkHealth(t, sumOf(t, p), hError, "Evicted")
	})
	t.Run("many restarts", func(t *testing.T) {
		p := base()
		p.Status.ContainerStatuses[0].RestartCount = 6
		s := sumOf(t, p)
		checkHealth(t, s, hWarning, "Running")
		if s.Fields["restarts"] != "6" || s.GetPod().Restarts != 6 {
			t.Errorf("restarts = %q", s.Fields["restarts"])
		}
	})
	t.Run("init waiting", func(t *testing.T) {
		p := base()
		p.Status.Phase = corev1.PodPending
		p.Spec.InitContainers = []corev1.Container{{Name: "init", Image: "busybox"}}
		p.Status.InitContainerStatuses = []corev1.ContainerStatus{{Name: "init", State: corev1.ContainerState{Running: &corev1.ContainerStateRunning{}}}}
		checkHealth(t, sumOf(t, p), hProgressing, "Init:0/1")
		p.Status.InitContainerStatuses[0].State = waiting("CrashLoopBackOff")
		s := sumOf(t, p)
		checkHealth(t, s, hError, "Init:CrashLoopBackOff")
		if !s.GetPod().Containers[0].Init {
			t.Error("init container not flagged")
		}
	})
	t.Run("terminating", func(t *testing.T) {
		p := base()
		now := metav1.Now()
		p.DeletionTimestamp = &now
		s := sumOf(t, p)
		checkHealth(t, s, hProgressing, "Terminating")
		if !s.Deleting {
			t.Error("deleting not set")
		}
	})
}

func TestWorkloadSummaries(t *testing.T) {
	t.Run("deployment ok", func(t *testing.T) {
		s := sumOf(t, deployment(om("ns", "web", "d1"), 3, 3))
		checkHealth(t, s, hOK, "3/3 ready")
		w := s.GetWorkload()
		if w == nil || !w.Scalable || !w.Restartable || w.Selector["app"] != "web" || w.Desired != 3 {
			t.Errorf("bad detail %v", w)
		}
		if s.Fields["ready"] != "3/3" || s.Fields["updated"] != "3" || s.Fields["available"] != "3" {
			t.Errorf("bad fields %v", s.Fields)
		}
	})
	t.Run("deployment rollout", func(t *testing.T) {
		d := deployment(om("ns", "web", "d1"), 3, 3)
		d.Status.UpdatedReplicas = 1
		d.Status.Replicas = 4
		checkHealth(t, sumOf(t, d), hProgressing, "3/3 ready")
		d = deployment(om("ns", "web", "d1"), 3, 3)
		d.Generation = 2
		d.Status.ObservedGeneration = 1
		checkHealth(t, sumOf(t, d), hProgressing, "3/3 ready")
	})
	t.Run("deployment none ready", func(t *testing.T) {
		checkHealth(t, sumOf(t, deployment(om("ns", "web", "d1"), 2, 0)), hError, "0/2 ready")
	})
	t.Run("deployment partially ready", func(t *testing.T) {
		checkHealth(t, sumOf(t, deployment(om("ns", "web", "d1"), 3, 2)), hWarning, "2/3 ready")
	})
	t.Run("deployment deadline exceeded", func(t *testing.T) {
		d := deployment(om("ns", "web", "d1"), 2, 0)
		d.Status.UpdatedReplicas = 0
		d.Status.Conditions = []appsv1.DeploymentCondition{{Type: appsv1.DeploymentProgressing, Status: corev1.ConditionFalse, Reason: "ProgressDeadlineExceeded"}}
		checkHealth(t, sumOf(t, d), hError, "0/2 ready")
	})
	t.Run("deployment scaled to zero", func(t *testing.T) {
		checkHealth(t, sumOf(t, deployment(om("ns", "web", "d1"), 0, 0)), hOK, "0/0 ready")
	})
	t.Run("replicaset", func(t *testing.T) {
		s := sumOf(t, replicaSet(om("ns", "web-1", "rs1"), 2))
		checkHealth(t, s, hOK, "2/2 ready")
		if s.Fields["desired"] != "2" || s.Fields["current"] != "2" || s.Fields["ready"] != "2" {
			t.Errorf("bad fields %v", s.Fields)
		}
	})
	t.Run("statefulset", func(t *testing.T) {
		r := int32(2)
		sts := &appsv1.StatefulSet{
			TypeMeta: metav1.TypeMeta{APIVersion: "apps/v1", Kind: "StatefulSet"}, ObjectMeta: om("ns", "db", "s1"),
			Spec:   appsv1.StatefulSetSpec{Replicas: &r},
			Status: appsv1.StatefulSetStatus{ReadyReplicas: 1, UpdatedReplicas: 2, CurrentRevision: "a", UpdateRevision: "a"},
		}
		s := sumOf(t, sts)
		checkHealth(t, s, hWarning, "1/2 ready")
		if s.Fields["ready"] != "1/2" {
			t.Errorf("ready %q", s.Fields["ready"])
		}
		sts.Status.UpdateRevision = "b"
		checkHealth(t, sumOf(t, sts), hProgressing, "1/2 ready")
	})
	t.Run("daemonset", func(t *testing.T) {
		ds := &appsv1.DaemonSet{
			TypeMeta: metav1.TypeMeta{APIVersion: "apps/v1", Kind: "DaemonSet"}, ObjectMeta: om("ns", "agent", "ds1"),
			Status: appsv1.DaemonSetStatus{DesiredNumberScheduled: 3, CurrentNumberScheduled: 3, NumberReady: 3, UpdatedNumberScheduled: 3, NumberAvailable: 3},
		}
		s := sumOf(t, ds)
		checkHealth(t, s, hOK, "3/3 ready")
		if s.GetWorkload().Scalable || !s.GetWorkload().Restartable {
			t.Error("daemonset must be restartable, not scalable")
		}
		ds.Status.NumberReady = 0
		checkHealth(t, sumOf(t, ds), hError, "0/3 ready")
	})
	t.Run("job", func(t *testing.T) {
		j := job(om("ns", "j", "j1"))
		s := sumOf(t, j)
		checkHealth(t, s, hProgressing, "Running")
		if s.Fields["completions"] != "0/1" {
			t.Errorf("completions %q", s.Fields["completions"])
		}
		j.Status.Conditions = []batchv1.JobCondition{{Type: batchv1.JobComplete, Status: corev1.ConditionTrue}}
		j.Status.Succeeded = 1
		start := metav1.NewTime(created.Add(0))
		end := metav1.NewTime(created.Add(90e9))
		j.Status.StartTime, j.Status.CompletionTime = &start, &end
		s = sumOf(t, j)
		checkHealth(t, s, hOK, "Complete")
		if s.Fields["duration"] != "1m30s" || s.Fields["completions"] != "1/1" {
			t.Errorf("bad fields %v", s.Fields)
		}
		j.Status.Conditions = []batchv1.JobCondition{{Type: batchv1.JobFailed, Status: corev1.ConditionTrue}}
		checkHealth(t, sumOf(t, j), hError, "Failed")
	})
	t.Run("cronjob", func(t *testing.T) {
		cj := cronJob(om("ns", "cj", "c1"))
		s := sumOf(t, cj)
		checkHealth(t, s, hOK, "Scheduled")
		if s.Fields["schedule"] != "*/5 * * * *" || s.Fields["suspend"] != "false" || s.Fields["active"] != "0" {
			t.Errorf("bad fields %v", s.Fields)
		}
	})
}

func TestServiceNodeEventSummaries(t *testing.T) {
	t.Run("service", func(t *testing.T) {
		svc := service(om("ns", "web", "s1"), map[string]string{"app": "web"})
		svc.Spec.Ports = []corev1.ServicePort{{Port: 80, Protocol: corev1.ProtocolTCP, TargetPort: intstr.FromInt(8080)}, {Port: 443, TargetPort: intstr.FromString("https")}}
		s := sumOf(t, svc)
		checkHealth(t, s, hOK, "ClusterIP")
		d := s.GetService()
		if d.Ports[0] != "80/TCP->8080" || d.Ports[1] != "443/TCP->https" || d.Selector["app"] != "web" || d.ClusterIp != "10.96.0.10" {
			t.Errorf("bad detail %v", d)
		}
		if s.Fields["ports"] != "80/TCP,443/TCP" || s.Fields["external_ip"] != "<none>" {
			t.Errorf("bad fields %v", s.Fields)
		}
		svc.Spec.Type = corev1.ServiceTypeLoadBalancer
		checkHealth(t, sumOf(t, svc), hProgressing, "Pending")
	})
	t.Run("node", func(t *testing.T) {
		n := nodeObj("n1", "n1", true)
		n.Labels = map[string]string{"node-role.kubernetes.io/control-plane": ""}
		n.Status.NodeInfo.KubeletVersion = "v1.35.0"
		n.Status.Allocatable = corev1.ResourceList{corev1.ResourceCPU: resource.MustParse("4"), corev1.ResourceMemory: resource.MustParse("8Gi")}
		s := sumOf(t, n)
		checkHealth(t, s, hOK, "Ready")
		d := s.GetNode()
		if !d.Ready || d.Roles[0] != "control-plane" || d.Allocatable.CpuMillis != 4000 || d.KubeletVersion != "v1.35.0" {
			t.Errorf("bad detail %v", d)
		}
		checkHealth(t, sumOf(t, nodeObj("n2", "n2", false)), hError, "NotReady")
		n.Status.Conditions = append(n.Status.Conditions, corev1.NodeCondition{Type: corev1.NodeDiskPressure, Status: corev1.ConditionTrue})
		checkHealth(t, sumOf(t, n), hWarning, "Ready,DiskPressure")
	})
	t.Run("event", func(t *testing.T) {
		ev := event(om("ns", "e1", "e1"), "Warning", "BackOff", corev1.ObjectReference{APIVersion: "v1", Kind: "Pod", Name: "p", Namespace: "ns", UID: "p1"})
		s := sumOf(t, ev)
		checkHealth(t, s, hWarning, "BackOff")
		d := s.GetEvent()
		if d.Count != 3 || d.Involved.GetUid() != "p1" || d.Involved.GetKind().GetKind() != "Pod" || d.LastSeen == nil {
			t.Errorf("bad detail %v", d)
		}
		if s.Fields["object"] != "pod/p" || s.Fields["last_seen"] != "2025-06-01T12:00:00Z" {
			t.Errorf("bad fields %v", s.Fields)
		}
		if !d.FirstSeen.AsTime().Equal(d.LastSeen.AsTime()) {
			t.Errorf("first seen of a single event = %v, want its last seen %v", d.FirstSeen.AsTime(), d.LastSeen.AsTime())
		}
		ev.FirstTimestamp = metav1.NewTime(created.Add(-20 * time.Minute))
		if got := sumOf(t, ev).GetEvent().FirstSeen.AsTime(); !got.Equal(created.Add(-20 * time.Minute)) {
			t.Errorf("first seen = %v, want the event's firstTimestamp", got)
		}
		ev.Type = "Normal"
		checkHealth(t, sumOf(t, ev), hOK, "BackOff")
	})
}

func TestStorageAndMiscSummaries(t *testing.T) {
	for phase, want := range map[corev1.PersistentVolumeClaimPhase]ketuiv1.Health{
		corev1.ClaimBound: hOK, corev1.ClaimPending: hProgressing, corev1.ClaimLost: hError,
	} {
		checkHealth(t, sumOf(t, pvc(om("ns", "data", "c1"), phase, "pv-1")), want, string(phase))
	}
	s := sumOf(t, pvc(om("ns", "data", "c1"), corev1.ClaimBound, "pv-1"))
	if s.Fields["volume"] != "pv-1" {
		t.Errorf("volume %q", s.Fields["volume"])
	}
	checkHealth(t, sumOf(t, pv("pv-1", "v1")), hOK, "Bound")
	ns := &corev1.Namespace{TypeMeta: metav1.TypeMeta{APIVersion: "v1", Kind: "Namespace"}, ObjectMeta: om("", "ns", "n"), Status: corev1.NamespaceStatus{Phase: corev1.NamespaceActive}}
	checkHealth(t, sumOf(t, ns), hOK, "Active")
}

func TestSecretSummaryHasNoData(t *testing.T) {
	sec := secretMeta(mustUnstructured(t, secret(withLabels(om("ns", "sec", "s1"), "a", "b"))))
	s, err := summarize("ctx", builtinByGVR(gvrSecrets), sec)
	if err != nil {
		t.Fatal(err)
	}
	if s.GetRef().GetName() != "sec" || s.Labels["a"] != "b" || s.Fields["age"] == "" || len(s.Fields) != 1 {
		t.Errorf("bad secret summary %v", s)
	}
}

func TestGenericSummary(t *testing.T) {
	printer := &printerColumns{}
	printer.set([]crdColumn{
		{Name: "Size", Type: "integer", JSONPath: ".spec.size"},
		{Name: "Color", Type: "string", JSONPath: ".spec.color", Priority: 1},
		{Name: "Ports", Type: "string", JSONPath: ".spec.ports[*].port"},
		{Name: "Missing", Type: "string", JSONPath: ".status.nothing"},
		{Name: "Age", Type: "date", JSONPath: ".metadata.creationTimestamp"},
	}, time.Now())
	_, cols, _ := printer.get()
	if len(cols) != 5 || cols[0].Key != "size" || cols[0].Type != tNum || cols[1].Priority != 1 || cols[4].Key != "age" {
		t.Fatalf("bad columns %v", cols)
	}
	ki := &kindInfo{gvr: gvrWidgets, gvk: gvrWidgets.GroupVersion().WithKind("Widget"), printer: printer,
		kind: &ketuiv1.Kind{Group: "example.com", Version: "v1", Kind: "Widget", Columns: cols}}

	s, err := summarize("ctx", ki, widget(om("ns", "w", "w1"), "True"))
	if err != nil {
		t.Fatal(err)
	}
	checkHealth(t, s, hOK, "Ready")
	if s.Fields["size"] != "3" || s.Fields["color"] != "blue" || s.Fields["ports"] != "80,443" || s.Fields["missing"] != "" || s.Fields["age"] == "" {
		t.Errorf("bad fields %v", s.Fields)
	}
	if s.GetDetail() != nil {
		t.Error("generic summary has a detail")
	}
	s, _ = summarize("ctx", ki, widget(om("ns", "w", "w1"), "False"))
	checkHealth(t, s, hError, "Because")
	s, _ = summarize("ctx", ki, widget(om("ns", "w", "w1"), ""))
	checkHealth(t, s, hUnknown, "")

	// Available is used when there is no Ready condition.
	u := widget(om("ns", "w", "w1"), "")
	u.Object["status"] = map[string]any{"conditions": []any{map[string]any{"type": "Available", "status": "True"}}}
	s, _ = summarize("ctx", ki, u)
	checkHealth(t, s, hOK, "Available")
}

func TestManagerSummarizeTypedAndOwners(t *testing.T) {
	e := newTestEnv(t, realClock{}, Options{})
	p := runningPod(ownedBy(om("ns", "p", "p1"), "apps/v1", "ReplicaSet", "web-1", "rs1"), "n1")
	p.TypeMeta = metav1.TypeMeta{} // typed object without TypeMeta: kind comes from the scheme
	s, err := e.m.Summarize(testCtx, p)
	if err != nil {
		t.Fatal(err)
	}
	if s.GetRef().GetKind().GetKind() != "Pod" || s.GetRef().GetContext() != testCtx || s.GetPod() == nil {
		t.Errorf("bad summary %v", s)
	}
	if len(s.Owners) != 1 || s.Owners[0].Kind.Group != "apps" || s.Owners[0].Kind.Kind != "ReplicaSet" || !s.Owners[0].Controller || s.Owners[0].Uid != "rs1" {
		t.Errorf("bad owners %v", s.Owners)
	}
	// Custom resources use the CRD's printer columns, once their kind was opened.
	if _, _, err := e.m.ResolveKind(context.Background(), testCtx, kindRefOf("example.com", "Widget")); err != nil {
		t.Fatal(err)
	}
	s, err = e.m.Summarize(testCtx, widget(om("ns", "w", "w1"), "True"))
	if err != nil {
		t.Fatal(err)
	}
	if s.Fields["size"] != "3" {
		t.Errorf("CR printer columns not applied: %v", s.Fields)
	}
	if _, err := e.m.Summarize(testCtx, 42); err == nil {
		t.Error("expected an error for a non-object")
	}
}
