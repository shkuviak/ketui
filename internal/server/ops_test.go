package server

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"
	"google.golang.org/protobuf/proto"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	clienttesting "k8s.io/client-go/testing"

	ketuiv1 "ketui/gen/ketui/v1"
	"ketui/gen/ketui/v1/ketuiv1connect"
	"ketui/internal/config"
)

var (
	deployGVR = schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "deployments"}
	deployRef = func(ctx string) *ketuiv1.ResourceRef {
		return &ketuiv1.ResourceRef{Context: ctx, Kind: &ketuiv1.KindRef{Group: "apps", Kind: "Deployment"}, Namespace: "default", Name: "api"}
	}
)

const protectionConfig = `
contexts:
  ro: { protected: true, readOnly: true }
`

func resClient(h *harness) ketuiv1connect.ResourceServiceClient {
	return ketuiv1connect.NewResourceServiceClient(h.bearer(), h.http.URL)
}

func codeOf(t *testing.T, err error) connect.Code {
	t.Helper()
	if err == nil {
		return 0
	}
	return connect.CodeOf(err)
}

func TestProtection(t *testing.T) {
	h := newHarness(t, harnessOpts{configYAML: protectionConfig, objs: []runtime.Object{testDeployment()}})
	c := resClient(h)
	ctx := context.Background()

	// read-only: refused even with the right confirmation.
	_, err := c.Delete(ctx, connect.NewRequest(&ketuiv1.DeleteRequest{Ref: deployRef("ro"), ConfirmName: "api"}))
	if codeOf(t, err) != connect.CodePermissionDenied || !strings.Contains(err.Error(), "context is read-only") {
		t.Fatalf("read-only: %v", err)
	}
	_, err = c.Scale(ctx, connect.NewRequest(&ketuiv1.ScaleRequest{Ref: deployRef("ro"), Replicas: 1}))
	if codeOf(t, err) != connect.CodePermissionDenied {
		t.Fatalf("read-only scale: %v", err)
	}

	// Protected by pattern ("prod"): confirmation required.
	for _, confirm := range []string{"", "wrong"} {
		_, err = c.Restart(ctx, connect.NewRequest(&ketuiv1.RestartRequest{Ref: deployRef("prod-eu"), ConfirmName: confirm}))
		if codeOf(t, err) != connect.CodeFailedPrecondition || !strings.Contains(err.Error(), "confirmation required") {
			t.Fatalf("protected, confirm %q: %v", confirm, err)
		}
	}
	_, err = c.Apply(ctx, connect.NewRequest(&ketuiv1.ApplyRequest{Ref: deployRef("prod-eu"), Yaml: "x: 1", ResourceVersion: "1"}))
	if codeOf(t, err) != connect.CodeFailedPrecondition {
		t.Fatalf("protected apply: %v", err)
	}
	if _, err = c.Restart(ctx, connect.NewRequest(&ketuiv1.RestartRequest{Ref: deployRef("prod-eu"), ConfirmName: "api"})); err != nil {
		t.Fatalf("confirmed restart: %v", err)
	}

	// Unprotected Context: no confirmation needed.
	if _, err = c.Delete(ctx, connect.NewRequest(&ketuiv1.DeleteRequest{Ref: deployRef("dev")})); err != nil {
		t.Fatalf("dev delete: %v", err)
	}
}

func TestContextsMergeProtection(t *testing.T) {
	h := newHarness(t, harnessOpts{configYAML: protectionConfig})
	c := ketuiv1connect.NewContextServiceClient(h.bearer(), h.http.URL)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	res, err := c.ListContexts(ctx, connect.NewRequest(&ketuiv1.ListContextsRequest{}))
	if err != nil {
		t.Fatal(err)
	}
	got := map[string][2]bool{}
	for _, ci := range res.Msg.Contexts {
		got[ci.Name] = [2]bool{ci.Protected, ci.ReadOnly}
	}
	if got["dev"] != [2]bool{false, false} || got["prod-eu"] != [2]bool{true, false} || got["ro"] != [2]bool{true, true} {
		t.Fatalf("got %v", got)
	}
	// The Manager's data must not be mutated.
	if h.mgr.contexts[1].Protected {
		t.Fatal("manager ContextInfo was mutated")
	}

	stream, err := c.WatchContexts(ctx, connect.NewRequest(&ketuiv1.WatchContextsRequest{}))
	if err != nil {
		t.Fatal(err)
	}
	if !stream.Receive() {
		t.Fatal(stream.Err())
	}
	sp, err := c.UpdateContext(ctx, connect.NewRequest(&ketuiv1.UpdateContextRequest{Context: "dev", Protected: proto.Bool(true), Accent: proto.String("teal")}))
	if err != nil || !sp.Msg.Context.Protected {
		t.Fatalf("UpdateContext: %v %v", err, sp)
	}
	if !stream.Receive() {
		t.Fatal(stream.Err())
	}
	for _, ci := range stream.Msg().Contexts {
		if ci.Name == "dev" && (!ci.Protected || ci.Accent != "teal") {
			t.Fatalf("WatchContexts did not reflect UpdateContext: %v", ci)
		}
	}
	if _, err := c.SetProtectPattern(ctx, connect.NewRequest(&ketuiv1.SetProtectPatternRequest{Pattern: "("})); connect.CodeOf(err) != connect.CodeInvalidArgument {
		t.Fatalf("invalid pattern: %v", err)
	}
	if _, err := c.SetProtectPattern(ctx, connect.NewRequest(&ketuiv1.SetProtectPatternRequest{Pattern: "^live-"})); err != nil {
		t.Fatal(err)
	}
	if !stream.Receive() || stream.Msg().ProtectPattern != "^live-" {
		t.Fatalf("WatchContexts did not reflect SetProtectPattern: %v", stream.Msg())
	}
	h.mgr.emitContexts()
	if !stream.Receive() {
		t.Fatal("no update after kube ContextEvent")
	}

	ns, err := c.ListNamespaces(ctx, connect.NewRequest(&ketuiv1.ListNamespacesRequest{Context: "dev"}))
	if err != nil {
		t.Fatal(err)
	}
	_ = ns // the fake cluster has no namespaces; the call itself must work
}

func TestApply(t *testing.T) {
	h := newHarness(t, harnessOpts{objs: []runtime.Object{testDeployment()}})
	c := resClient(h)
	ctx := context.Background()

	got, err := c.GetObject(ctx, connect.NewRequest(&ketuiv1.GetObjectRequest{Ref: deployRef("dev")}))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(got.Msg.Yaml, "managedFields") || got.Msg.ResourceVersion != "7" {
		t.Fatalf("GetObject: rv=%q yaml=%s", got.Msg.ResourceVersion, got.Msg.Yaml)
	}
	edited := strings.Replace(got.Msg.Yaml, "replicas: 2", "replicas: 5", 1)

	// Success path: the update carries the base resourceVersion.
	var sentRV string
	h.dyn.PrependReactor("update", "deployments", func(a clienttesting.Action) (bool, runtime.Object, error) {
		sentRV = a.(clienttesting.UpdateAction).GetObject().(*unstructured.Unstructured).GetResourceVersion()
		return false, nil, nil
	})
	res, err := c.Apply(ctx, connect.NewRequest(&ketuiv1.ApplyRequest{Ref: deployRef("dev"), Yaml: edited, ResourceVersion: "7"}))
	if err != nil || res.Msg.Conflict {
		t.Fatalf("apply: %v %v", err, res)
	}
	if sentRV != "7" {
		t.Fatalf("resourceVersion sent = %q", sentRV)
	}
	obj, _ := h.dyn.Resource(deployGVR).Namespace("default").Get(ctx, "api", metav1.GetOptions{})
	if r, _, _ := unstructured.NestedInt64(obj.Object, "spec", "replicas"); r != 5 {
		t.Fatalf("replicas = %d", r)
	}

	// Conflict path.
	h.dyn.PrependReactor("update", "deployments", func(clienttesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewConflict(schema.GroupResource{Group: "apps", Resource: "deployments"}, "api", errors.New("stale"))
	})
	res, err = c.Apply(ctx, connect.NewRequest(&ketuiv1.ApplyRequest{Ref: deployRef("dev"), Yaml: edited, ResourceVersion: "1"}))
	if err != nil {
		t.Fatalf("conflict must not be an error: %v", err)
	}
	if !res.Msg.Conflict || !strings.Contains(res.Msg.CurrentYaml, "name: api") || strings.Contains(res.Msg.CurrentYaml, "managedFields") {
		t.Fatalf("conflict response: %v", res.Msg)
	}

	// Name / kind mismatch.
	bad := strings.Replace(edited, "name: api", "name: other", 1)
	_, err = c.Apply(ctx, connect.NewRequest(&ketuiv1.ApplyRequest{Ref: deployRef("dev"), Yaml: bad, ResourceVersion: "7"}))
	if codeOf(t, err) != connect.CodeInvalidArgument {
		t.Fatalf("name mismatch: %v", err)
	}
	bad = strings.Replace(edited, "kind: Deployment", "kind: StatefulSet", 1)
	_, err = c.Apply(ctx, connect.NewRequest(&ketuiv1.ApplyRequest{Ref: deployRef("dev"), Yaml: bad, ResourceVersion: "7"}))
	if codeOf(t, err) != connect.CodeInvalidArgument {
		t.Fatalf("kind mismatch: %v", err)
	}
}

func TestScaleRestartDelete(t *testing.T) {
	h := newHarness(t, harnessOpts{objs: []runtime.Object{testDeployment()}})
	h.srv.opts.Now = func() time.Time { return time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC) }
	c := resClient(h)
	ctx := context.Background()
	get := func() *unstructured.Unstructured {
		o, err := h.dyn.Resource(deployGVR).Namespace("default").Get(ctx, "api", metav1.GetOptions{})
		if err != nil {
			t.Fatal(err)
		}
		return o
	}

	if _, err := c.Scale(ctx, connect.NewRequest(&ketuiv1.ScaleRequest{Ref: deployRef("dev"), Replicas: 4})); err != nil {
		t.Fatal(err)
	}
	var scaleSub string
	for _, a := range h.dyn.Actions() {
		if a.GetVerb() == "patch" {
			scaleSub = a.GetSubresource()
		}
	}
	if scaleSub != "scale" {
		t.Fatalf("scale went through subresource %q", scaleSub)
	}
	if r, _, _ := unstructured.NestedInt64(get().Object, "spec", "replicas"); r != 4 {
		t.Fatalf("replicas = %d", r)
	}
	if _, err := c.Scale(ctx, connect.NewRequest(&ketuiv1.ScaleRequest{Ref: deployRef("dev"), Replicas: -1})); codeOf(t, err) != connect.CodeInvalidArgument {
		t.Fatalf("negative replicas: %v", err)
	}

	if _, err := c.Restart(ctx, connect.NewRequest(&ketuiv1.RestartRequest{Ref: deployRef("dev")})); err != nil {
		t.Fatal(err)
	}
	ann, _, _ := unstructured.NestedString(get().Object, "spec", "template", "metadata", "annotations", RestartedAtAnnotation)
	if ann != "2026-01-02T03:04:05Z" {
		t.Fatalf("restartedAt = %q", ann)
	}

	h.dyn.ClearActions()
	if _, err := c.Delete(ctx, connect.NewRequest(&ketuiv1.DeleteRequest{Ref: deployRef("dev")})); err != nil {
		t.Fatal(err)
	}
	for _, a := range h.dyn.Actions() {
		if d, ok := a.(clienttesting.DeleteAction); ok {
			if p := d.GetDeleteOptions().PropagationPolicy; p == nil || *p != metav1.DeletePropagationForeground {
				t.Fatalf("propagation = %v", p)
			}
		}
	}
	if _, err := h.dyn.Resource(deployGVR).Namespace("default").Get(ctx, "api", metav1.GetOptions{}); !apierrors.IsNotFound(err) {
		t.Fatalf("not deleted: %v", err)
	}
	_, err := c.Delete(ctx, connect.NewRequest(&ketuiv1.DeleteRequest{Ref: deployRef("dev")}))
	if codeOf(t, err) != connect.CodeNotFound {
		t.Fatalf("second delete: %v", err)
	}
}

func TestForbiddenMapsToPermissionDenied(t *testing.T) {
	h := newHarness(t, harnessOpts{objs: []runtime.Object{testDeployment()}})
	h.dyn.PrependReactor("delete", "deployments", func(clienttesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewForbidden(schema.GroupResource{Group: "apps", Resource: "deployments"}, "api", errors.New("rbac says no"))
	})
	_, err := resClient(h).Delete(context.Background(), connect.NewRequest(&ketuiv1.DeleteRequest{Ref: deployRef("dev")}))
	if codeOf(t, err) != connect.CodePermissionDenied || !strings.Contains(err.Error(), "forbidden") {
		t.Fatalf("got %v", err)
	}
}

func TestDescribe(t *testing.T) {
	h := newHarness(t, harnessOpts{objs: []runtime.Object{testDeployment(), testPod("api-1", "main")}})
	c := resClient(h)
	ctx := context.Background()
	res, err := c.Describe(ctx, connect.NewRequest(&ketuiv1.DescribeRequest{Ref: &ketuiv1.ResourceRef{
		Context: "dev", Kind: &ketuiv1.KindRef{Kind: "Pod"}, Namespace: "default", Name: "api-1"}}))
	if err != nil || !strings.Contains(res.Msg.Text, "api-1") || !strings.Contains(res.Msg.Text, "Containers:") {
		t.Fatalf("pod describe: %v %q", err, res)
	}
	// No rest.Config in the fake Clients: Deployment falls back to YAML + events.
	res, err = c.Describe(ctx, connect.NewRequest(&ketuiv1.DescribeRequest{Ref: deployRef("dev")}))
	if err != nil || !strings.Contains(res.Msg.Text, "kind: Deployment") || !strings.Contains(res.Msg.Text, "Events:") {
		t.Fatalf("fallback describe: %v %q", err, res)
	}
}

func TestConvertOpenAPI(t *testing.T) {
	doc := `{"components":{"schemas":{
	  "io.k8s.api.apps.v1.Deployment":{"type":"object","properties":{"spec":{"allOf":[{"$ref":"#/components/schemas/io.k8s.api.apps.v1.DeploymentSpec"}]}},
	    "x-kubernetes-group-version-kind":[{"group":"apps","version":"v1","kind":"Deployment"}]},
	  "io.k8s.api.apps.v1.DeploymentSpec":{"type":"object","properties":{"replicas":{"type":"integer"}}},
	  "io.k8s.unrelated":{"type":"string"}}}}`
	out := convertOpenAPI([]byte(doc), "apps", "v1", "Deployment")
	if !strings.Contains(out, `"$ref":"#/definitions/io.k8s.api.apps.v1.Deployment"`) ||
		!strings.Contains(out, `#/definitions/io.k8s.api.apps.v1.DeploymentSpec`) ||
		strings.Contains(out, "unrelated") || strings.Contains(out, "components") {
		t.Fatalf("got %s", out)
	}
	if convertOpenAPI([]byte(doc), "apps", "v1", "Nope") != "" {
		t.Fatal("unknown kind should give empty schema")
	}
}

func TestBrokenConfigFile(t *testing.T) {
	h := newHarness(t, harnessOpts{})
	c := ketuiv1connect.NewContextServiceClient(h.bearer(), h.http.URL)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	writeTestFile(t, h.cfg.Path(config.ConfigFile), "typo: 1\n")
	// The change is refused with the reason, instead of rewriting the user's file.
	_, err := c.UpdateContext(ctx, connect.NewRequest(&ketuiv1.UpdateContextRequest{Context: "dev", Accent: proto.String("teal")}))
	if connect.CodeOf(err) != connect.CodeFailedPrecondition || !strings.Contains(err.Error(), "typo") {
		t.Fatalf("UpdateContext: %v", err)
	}
	if err := h.cfg.Watch(ctx); err != nil {
		t.Fatal(err)
	}
	stream, err := c.WatchContexts(ctx, connect.NewRequest(&ketuiv1.WatchContextsRequest{}))
	if err != nil {
		t.Fatal(err)
	}
	writeTestFile(t, h.cfg.Path(config.ConfigFile), "typo: 2\n")
	for stream.Receive() {
		if strings.Contains(stream.Msg().SettingsError, "typo") {
			return
		}
	}
	t.Fatalf("WatchContexts never reported the error: %v", stream.Err())
}
