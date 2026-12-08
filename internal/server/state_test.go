package server

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"

	ketuiv1 "ketui/gen/ketui/v1"
	"ketui/gen/ketui/v1/ketuiv1connect"
)

func layoutPresetReq(kind *ketuiv1.KindRef, p *ketuiv1.LayoutPreset, create bool) *connect.Request[ketuiv1.SaveLayoutPresetRequest] {
	return connect.NewRequest(&ketuiv1.SaveLayoutPresetRequest{Kind: kind, Preset: p, Create: create})
}

func paneLeaf(id, view string, source string) *ketuiv1.LayoutNode {
	return &ketuiv1.LayoutNode{Node: &ketuiv1.LayoutNode_Pane{Pane: &ketuiv1.LayoutPane{Id: id, View: view, Source: source}}}
}

func twoPanes(name, source string) *ketuiv1.LayoutPreset {
	return &ketuiv1.LayoutPreset{Name: name, Root: &ketuiv1.LayoutNode{Node: &ketuiv1.LayoutNode_Split{Split: &ketuiv1.LayoutSplit{
		Direction: ketuiv1.SplitDirection_SPLIT_DIRECTION_ROW,
		Sizes:     []float64{70, 30},
		Children:  []*ketuiv1.LayoutNode{paneLeaf("main", "primary", ""), paneLeaf("logs", "logs", source)},
	}}}}
}

func TestLayoutPresetHandlers(t *testing.T) {
	h := newHarness(t, harnessOpts{})
	c := ketuiv1connect.NewStateServiceClient(h.bearer(), h.http.URL)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := h.cfg.Watch(ctx); err != nil {
		t.Fatal(err)
	}
	stream, err := c.WatchLayouts(ctx, connect.NewRequest(&ketuiv1.GetLayoutsRequest{}))
	if err != nil {
		t.Fatal(err)
	}
	if !stream.Receive() {
		t.Fatal(stream.Err())
	}
	dep := &ketuiv1.KindRef{Group: "apps", Kind: "Deployment"}

	code := func(err error) connect.Code {
		var ce *connect.Error
		if !errors.As(err, &ce) {
			t.Fatalf("not a connect error: %v", err)
		}
		return ce.Code()
	}

	// Save (create) and the stream pushes the new set.
	res, err := c.SaveLayoutPreset(ctx, layoutPresetReq(dep, twoPanes("tail", ""), true))
	if err != nil {
		t.Fatal(err)
	}
	l := res.Msg.Layout
	if len(l.Presets) != 3 || l.Presets[2].Name != "tail" || l.Builtin {
		t.Fatalf("got %v", l)
	}
	if !stream.Receive() {
		t.Fatal(stream.Err())
	}
	if got := stream.Msg().Layouts[0]; len(got.Presets) != 3 {
		t.Fatalf("stream not updated: %v", got)
	}

	// Error codes.
	_, err = c.SaveLayoutPreset(ctx, layoutPresetReq(dep, twoPanes("tail", ""), true))
	if code(err) != connect.CodeAlreadyExists {
		t.Fatalf("create twice: %v", err)
	}
	_, err = c.SaveLayoutPreset(ctx, layoutPresetReq(dep, twoPanes("debug", "pod"), false))
	if code(err) != connect.CodeInvalidArgument || !strings.Contains(err.Error(), `apps/Deployment preset "debug": pane "logs": unknown source "pod"`) {
		t.Fatalf("invalid: %v", err)
	}
	_, err = c.SaveLayoutPreset(ctx, connect.NewRequest(&ketuiv1.SaveLayoutPresetRequest{Kind: dep}))
	if code(err) != connect.CodeInvalidArgument {
		t.Fatalf("no preset: %v", err)
	}
	_, err = c.DeleteLayoutPreset(ctx, connect.NewRequest(&ketuiv1.DeleteLayoutPresetRequest{Kind: dep, Name: "debug"}))
	if code(err) != connect.CodeFailedPrecondition {
		t.Fatalf("delete builtin: %v", err)
	}
	_, err = c.DeleteLayoutPreset(ctx, connect.NewRequest(&ketuiv1.DeleteLayoutPresetRequest{Kind: dep, Name: "nope"}))
	if code(err) != connect.CodeNotFound {
		t.Fatalf("delete unknown: %v", err)
	}

	// Override a built-in, then delete reverts it.
	res, err = c.SaveLayoutPreset(ctx, layoutPresetReq(dep, twoPanes("overview", ""), false))
	if err != nil || !res.Msg.Layout.Presets[0].Overridden {
		t.Fatalf("%v %v", err, res)
	}
	del, err := c.DeleteLayoutPreset(ctx, connect.NewRequest(&ketuiv1.DeleteLayoutPresetRequest{Kind: dep, Name: "overview"}))
	if err != nil || !del.Msg.Layout.Presets[0].Builtin {
		t.Fatalf("%v %v", err, del)
	}
	del, err = c.DeleteLayoutPreset(ctx, connect.NewRequest(&ketuiv1.DeleteLayoutPresetRequest{Kind: dep, Name: "tail"}))
	if err != nil || !del.Msg.Layout.Builtin || len(del.Msg.Layout.Presets) != 2 {
		t.Fatalf("%v %v", err, del)
	}
	get, err := c.GetLayouts(ctx, connect.NewRequest(&ketuiv1.GetLayoutsRequest{}))
	if err != nil || !get.Msg.Layouts[0].Builtin {
		t.Fatalf("%v %v", err, get)
	}

	// A broken file on disk: saving is refused rather than overwriting it.
	writeTestFile(t, h.cfg.Path("layouts.yaml"), "version: 9\n")
	_, err = c.SaveLayoutPreset(ctx, layoutPresetReq(dep, twoPanes("x", ""), false))
	if code(err) != connect.CodeFailedPrecondition {
		t.Fatalf("broken file: %v", err)
	}
}
