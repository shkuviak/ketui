package server

import (
	"testing"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
)

func TestPodLost(t *testing.T) {
	pod := func(uid types.UID, phase corev1.PodPhase, deleting bool) *corev1.Pod {
		p := testPod("api", "main")
		p.UID, p.Status.Phase = uid, phase
		if deleting {
			now := metav1.Now()
			p.DeletionTimestamp = &now
		}
		return p
	}
	was := pod("same", corev1.PodRunning, false)
	for _, c := range []struct {
		now  *corev1.Pod
		want string
	}{
		{pod("same", corev1.PodRunning, false), ""},
		{pod("same", corev1.PodRunning, true), `pod "api" is terminating`},
		{pod("same", corev1.PodFailed, false), `pod "api" is not running (phase Failed)`},
		{pod("same", "", false), `pod "api" is not running (phase Unknown)`},
		{pod("other", corev1.PodRunning, false), `pod "api" was replaced`},
	} {
		if got := podLost(was, c.now); got != c.want {
			t.Errorf("got %q, want %q", got, c.want)
		}
	}
}
