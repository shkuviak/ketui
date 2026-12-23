package server

import (
	"slices"
	"testing"

	"google.golang.org/protobuf/reflect/protoreflect"
	"google.golang.org/protobuf/reflect/protoregistry"
)

// notGuarded are the calls that change nothing in a cluster. A new call goes here, or its request gets a
// `ref` and a `confirm_name`, which is what protects it.
var notGuarded = []string{
	// This machine: KETUI's own settings and state, sessions, port-forward registry.
	"SystemService.Hello", "SystemService.NewLoginCode",
	"ContextService.UpdateContext", "ContextService.SetProtectPattern",
	"StateService.GetState", "StateService.SaveState", "StateService.GetLayouts", "StateService.WatchLayouts",
	"StateService.SaveLayoutPreset", "StateService.DeleteLayoutPreset", "PortForwardService.StopPortForward",
}

func TestEveryMutationIsGuarded(t *testing.T) {
	reads := []string{"Get", "List", "Watch", "Check", "Describe", "Search", "Prefetch", "Logs", "RolloutHistory", "Resolve"}
	var unknown []string
	protoregistry.GlobalFiles.RangeFilesByPackage("ketui.v1", func(f protoreflect.FileDescriptor) bool {
		for i := range f.Services().Len() {
			svc := f.Services().Get(i)
			for j := range svc.Methods().Len() {
				m := svc.Methods().Get(j)
				name := string(svc.Name()) + "." + string(m.Name())
				if m.Input().Fields().ByName("confirm_name") != nil {
					msg, err := protoregistry.GlobalTypes.FindMessageByName(m.Input().FullName())
					if err != nil {
						t.Fatal(err)
					}
					if _, ok := msg.New().Interface().(mutation); !ok {
						t.Errorf("%s has a confirm_name but no ref: it isn't guarded", name)
					}
					continue
				}
				read := slices.ContainsFunc(reads, func(p string) bool { return len(m.Name()) >= len(p) && string(m.Name())[:len(p)] == p })
				if !read && !slices.Contains(notGuarded, name) {
					unknown = append(unknown, name)
				}
			}
		}
		return true
	})
	for _, name := range unknown {
		t.Errorf("%s: does it change a cluster? Then its request needs `ref` and `confirm_name`, else add it to notGuarded", name)
	}
}
