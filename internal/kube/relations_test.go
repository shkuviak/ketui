package kube

import (
	"context"
	"errors"
	"reflect"
	"testing"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	clienttesting "k8s.io/client-go/testing"

	ketuiv1 "ketui/gen/ketui/v1"
)

func vol(name string, src corev1.VolumeSource) corev1.Volume {
	return corev1.Volume{Name: name, VolumeSource: src}
}

// fixture: a small cluster with every kind of link.
func relationFixture() []runtime.Object {
	web := deployment(withLabels(om("ns", "web", "d1"), "tier", "front"), 2, 2)
	web.Spec.Template.Spec.Volumes = []corev1.Volume{
		vol("cfg", corev1.VolumeSource{ConfigMap: &corev1.ConfigMapVolumeSource{LocalObjectReference: corev1.LocalObjectReference{Name: "cm"}}}),
	}
	rs := replicaSet(ownedBy(om("ns", "web-1", "rs1"), "apps/v1", "Deployment", "web", "d1"), 2)
	p1 := runningPod(withLabels(ownedBy(om("ns", "web-1-a", "p1"), "apps/v1", "ReplicaSet", "web-1", "rs1"), "app", "web"), "n1")
	p2 := runningPod(withLabels(ownedBy(om("ns", "web-1-b", "p2"), "apps/v1", "ReplicaSet", "web-1", "rs1"), "app", "web"), "n1")
	p3 := runningPod(withLabels(om("ns", "other", "p3"), "app", "other"), "n2")
	p3.Spec.Volumes = []corev1.Volume{
		vol("a", corev1.VolumeSource{ConfigMap: &corev1.ConfigMapVolumeSource{LocalObjectReference: corev1.LocalObjectReference{Name: "cm"}}}),
		vol("b", corev1.VolumeSource{Projected: &corev1.ProjectedVolumeSource{Sources: []corev1.VolumeProjection{
			{Secret: &corev1.SecretProjection{LocalObjectReference: corev1.LocalObjectReference{Name: "sec"}}},
		}}}),
		vol("c", corev1.VolumeSource{PersistentVolumeClaim: &corev1.PersistentVolumeClaimVolumeSource{ClaimName: "data"}}),
		vol("d", corev1.VolumeSource{ConfigMap: &corev1.ConfigMapVolumeSource{LocalObjectReference: corev1.LocalObjectReference{Name: "absent"}}}),
	}
	// Uses ConfigMaps and Secrets through its environment and imagePullSecrets, not volumes.
	p4 := runningPod(om("ns", "env-user", "p4"), "n9")
	p4.Spec.InitContainers = []corev1.Container{{Name: "init", Image: "busybox", EnvFrom: []corev1.EnvFromSource{
		{ConfigMapRef: &corev1.ConfigMapEnvSource{LocalObjectReference: corev1.LocalObjectReference{Name: "init-cm"}}},
	}}}
	p4.Spec.Containers[0].EnvFrom = []corev1.EnvFromSource{
		{SecretRef: &corev1.SecretEnvSource{LocalObjectReference: corev1.LocalObjectReference{Name: "env-sec"}}},
	}
	p4.Spec.Containers[0].Env = []corev1.EnvVar{
		{Name: "LEVEL", ValueFrom: &corev1.EnvVarSource{ConfigMapKeyRef: &corev1.ConfigMapKeySelector{LocalObjectReference: corev1.LocalObjectReference{Name: "env-cm"}, Key: "level"}}},
		{Name: "TOKEN", ValueFrom: &corev1.EnvVarSource{SecretKeyRef: &corev1.SecretKeySelector{LocalObjectReference: corev1.LocalObjectReference{Name: "env-sec"}, Key: "token"}}},
	}
	p4.Spec.ImagePullSecrets = []corev1.LocalObjectReference{{Name: "pull"}}
	cj := cronJob(om("ns", "cj", "cj1"))
	j := job(ownedBy(om("ns", "cj-1", "j1"), "batch/v1", "CronJob", "cj", "cj1"))
	pj := runningPod(ownedBy(om("ns", "cj-1-x", "pj"), "batch/v1", "Job", "cj-1", "j1"), "n2")
	cmOwned := configMap(ownedBy(om("ns", "w-cfg", "cmw"), "example.com/v1", "Widget", "w", "w1"))
	return []runtime.Object{
		web, rs, p1, p2, p3, p4, cj, j, pj,
		configMap(om("ns", "init-cm", "cmi")), configMap(om("ns", "env-cm", "cme")),
		secret(om("ns", "env-sec", "sece")), secret(om("ns", "pull", "secp")),
		service(om("ns", "web-svc", "s1"), map[string]string{"app": "web"}),
		service(om("ns", "other-svc", "s2"), map[string]string{"app": "other"}),
		service(om("ns", "headless", "s3"), nil),
		nodeObj("n1", "n1", true), nodeObj("n2", "n2", true),
		configMap(om("ns", "cm", "cm1")), secret(om("ns", "sec", "sec1")),
		pvc(om("ns", "data", "c1"), corev1.ClaimBound, "pv-1"), pv("pv-1", "pv1"),
		event(om("ns", "e1", "e1"), "Warning", "BackOff", corev1.ObjectReference{Kind: "Pod", Name: "web-1-a", Namespace: "ns", UID: "p1"}),
		event(om("ns", "e2", "e2"), "Normal", "ScalingReplicaSet", corev1.ObjectReference{APIVersion: "apps/v1", Kind: "Deployment", Name: "web", Namespace: "ns", UID: "d1"}),
		event(om("default", "e3", "e3"), "Normal", "NodeReady", corev1.ObjectReference{Kind: "Node", Name: "n1", UID: "n1"}),
		// kubelet style: the node name in involvedObject.uid, not the node's uid
		event(om("default", "e4", "e4"), "Normal", "Starting", corev1.ObjectReference{Kind: "Node", Name: "n2", UID: "n2-name"}),
		widget(om("ns", "w", "w1"), "True"), cmOwned,
	}
}

// evalWait evaluates a Relation of an object: the uids of its members.
func evalWait(t *testing.T, cs *ctxState, gvr schema.GroupVersionResource, ns, name, rel string) []string {
	t.Helper()
	gvk := schema.GroupVersionKind{Group: gvrWidgets.Group, Kind: "Widget"}
	if gvr != gvrWidgets {
		gvk = cs.kindByGVR(gvr).gvk
	}
	return nodeUIDs(settleRelation(t, cs, &ketuiv1.ResourceRef{Kind: kindRefOf(gvk.Group, gvk.Kind), Namespace: ns, Name: name}, rel).members)
}

func TestRelations(t *testing.T) {
	e := newTestEnv(t, realClock{}, Options{LazyKindDelayMs: 1}, relationFixture()...)
	cs := e.warm(t)
	cases := []struct {
		gvr      schema.GroupVersionResource
		ns, name string
		rel      string
		want     []string
	}{
		{gvrPods, "ns", "web-1-a", relOwner, []string{"rs1"}},
		{gvrReplicaSets, "ns", "web-1", relOwner, []string{"d1"}},
		{gvrConfigMaps, "ns", "w-cfg", relOwner, []string{"w1"}}, // owner is a custom resource (lazy kind)
		{gvrDeployments, "ns", "web", relOwned, []string{"rs1"}},
		{gvrReplicaSets, "ns", "web-1", relOwned, []string{"p1", "p2"}},
		{gvrPods, "ns", "web-1-a", relEvents, []string{"e1"}},
		{gvrDeployments, "ns", "web", relEvents, []string{"e2"}},
		{gvrNodes, "", "n1", relEvents, []string{"e3"}},
		{gvrNodes, "", "n2", relEvents, []string{"e4"}},
		{gvrDeployments, "ns", "web", relPods, []string{"p1", "p2"}},
		{gvrReplicaSets, "ns", "web-1", relPods, []string{"p1", "p2"}},
		{gvrCronJobs, "ns", "cj", relPods, []string{"pj"}},
		{gvrJobs, "ns", "cj-1", relPods, []string{"pj"}},
		{gvrServices, "ns", "web-svc", relPods, []string{"p1", "p2"}},
		{gvrServices, "ns", "headless", relPods, nil},
		{gvrNodes, "", "n1", relPods, []string{"p1", "p2"}},
		{gvrNodes, "", "n2", relPods, []string{"p3", "pj"}},
		{gvrConfigMaps, "ns", "cm", relPods, []string{"p3"}},
		{gvrSecrets, "ns", "sec", relPods, []string{"p3"}},
		{gvrPVCs, "ns", "data", relPods, []string{"p3"}},
		{gvrPods, "ns", "web-1-a", relNode, []string{"n1"}},
		{gvrPods, "ns", "web-1-a", relServices, []string{"s1"}},
		{gvrPods, "ns", "other", relServices, []string{"s2"}},
		{gvrPods, "ns", "other", relConfigMaps, []string{"cm1"}},
		{gvrPods, "ns", "other", relSecrets, []string{"sec1"}},
		{gvrPods, "ns", "other", relPVCs, []string{"c1"}},
		{gvrDeployments, "ns", "web", relConfigMaps, []string{"cm1"}},
		{gvrPVCs, "ns", "data", relPV, []string{"pv1"}}, // PersistentVolumes are a lazy kind
		// envFrom / env valueFrom / imagePullSecrets count as uses, both ways
		{gvrSecrets, "ns", "env-sec", relPods, []string{"p4"}},
		{gvrSecrets, "ns", "pull", relPods, []string{"p4"}},
		{gvrConfigMaps, "ns", "env-cm", relPods, []string{"p4"}},
		{gvrConfigMaps, "ns", "init-cm", relPods, []string{"p4"}},
		{gvrPods, "ns", "env-user", relSecrets, []string{"sece", "secp"}},
		{gvrPods, "ns", "env-user", relConfigMaps, []string{"cme", "cmi"}},
	}
	for _, c := range cases {
		got := evalWait(t, cs, c.gvr, c.ns, c.name, c.rel)
		if !reflect.DeepEqual(got, c.want) {
			t.Errorf("%s %s/%s %s: got %v, want %v", c.gvr.Resource, c.ns, c.name, c.rel, got, c.want)
		}
	}
}

// The pods of a StatefulSet don't go through Jobs: they show without the right to list them.
func TestPodsWithoutUnrelatedRights(t *testing.T) {
	sts := &appsv1.StatefulSet{TypeMeta: metav1.TypeMeta{APIVersion: "apps/v1", Kind: "StatefulSet"}, ObjectMeta: om("ns", "db", "st1")}
	e := newTestEnv(t, realClock{}, Options{LazyKindDelayMs: 1}, sts, runningPod(ownedBy(om("ns", "db-0", "p1"), "apps/v1", "StatefulSet", "db", "st1"), "n1"))
	e.fc.dyn.PrependReactor("list", "jobs", func(clienttesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewForbidden(schema.GroupResource{Group: "batch", Resource: "jobs"}, "", errors.New("rbac says no"))
	})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	ch, err := e.m.Watch(ctx, relWatch(&ketuiv1.ResourceRef{Kind: kindRefOf("apps", "StatefulSet"), Namespace: "ns", Name: "db"}, relPods))
	if err != nil {
		t.Fatal(err)
	}
	if got := uids(flat(snapshot(t, ch))); !reflect.DeepEqual(got, []string{"p1"}) {
		t.Errorf("pods = %v", got)
	}
}
