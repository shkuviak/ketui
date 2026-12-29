// Package contract reads the cases of testdata/contract, shared by the Backend's tests and the web mock's.
// Only tests use it.
package contract

import (
	"encoding/json"
	"flag"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"testing"
)

var update = flag.Bool("update-contract", false, "rewrite the testdata/contract files that the Backend generates")

func path(name string) string {
	_, self, _, _ := runtime.Caller(0)
	return filepath.Join(filepath.Dir(self), "..", "..", "testdata", "contract", name)
}

// Read decodes a contract file into v.
func Read(t *testing.T, name string, v any) {
	t.Helper()
	b, err := os.ReadFile(path(name))
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(b, v); err != nil {
		t.Fatalf("%s: %v", name, err)
	}
}

// CheckGenerated compares a contract file with what the Backend says (rewritten first with -update-contract).
func CheckGenerated[T any](t *testing.T, name string, got map[string]T) {
	t.Helper()
	if *update {
		b, err := json.MarshalIndent(got, "", "  ")
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path(name), append(b, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	var want map[string]T
	Read(t, name, &want)
	for k, v := range got {
		if !reflect.DeepEqual(v, want[k]) {
			t.Errorf("%s: %s: got %v, want %v", name, k, v, want[k])
		}
	}
	for k := range want {
		if _, ok := got[k]; !ok {
			t.Errorf("%s: %s isn't one of the Backend's", name, k)
		}
	}
}
