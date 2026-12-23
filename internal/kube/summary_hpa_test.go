package kube

import (
	"testing"

	autoscalingv2 "k8s.io/api/autoscaling/v2"
	"k8s.io/apimachinery/pkg/runtime"
)

// Every type of metric, with the quantities as the controller measures them. The rules of the other
// columns are in testdata/contract/hpa.json.
func TestHPAMetrics(t *testing.T) {
	cases := []struct{ name, spec, status, want string }{
		{"resource average", `{"resource":{"name":"cpu","target":{"type":"AverageValue","averageValue":"500m"}}}`,
			`{"resource":{"name":"cpu","current":{"averageValue":"120m"}}}`, "cpu 120m/500m"},
		{"memory in bytes", `{"resource":{"name":"memory","target":{"type":"AverageValue","averageValue":"1536Mi"}}}`,
			`{"resource":{"name":"memory","current":{"averageValue":"268435456"}}}`, "memory 256Mi/1.5Gi"},
		{"container", `{"containerResource":{"name":"cpu","container":"app","target":{"type":"Utilization","averageUtilization":60}}}`,
			`{"containerResource":{"name":"cpu","container":"app","current":{"averageUtilization":12}}}`, "cpu[app] 12%/60%"},
		{"pods, in thousandths", `{"pods":{"metric":{"name":"rps"},"target":{"type":"AverageValue","averageValue":"100"}}}`,
			`{"pods":{"metric":{"name":"rps"},"current":{"averageValue":"33333m"}}}`, "rps 33.3/100"},
		{"object", `{"object":{"metric":{"name":"hits"},"describedObject":{"kind":"Ingress","name":"i"},"target":{"type":"Value","value":"2k"}}}`,
			`{"object":{"metric":{"name":"hits"},"describedObject":{"kind":"Ingress","name":"i"},"current":{"value":"1500"}}}`, "hits 1500/2k"},
		{"external average", `{"external":{"metric":{"name":"lag"},"target":{"type":"AverageValue","averageValue":"5"}}}`,
			`{"external":{"metric":{"name":"lag"},"current":{"averageValue":"7"}}}`, "lag 7/5"},
		{"not reported", `{"resource":{"name":"cpu","target":{"type":"Utilization","averageUtilization":60}}}`, `{}`, "cpu ?/60%"},
		{"reported for the metric it had before", `{"resource":{"name":"cpu","target":{"type":"Utilization","averageUtilization":60}}}`,
			`{"resource":{"name":"memory","current":{"averageUtilization":12}}}`, "cpu ?/60%"},
	}
	for _, c := range cases {
		var spec autoscalingv2.MetricSpec
		var status autoscalingv2.MetricStatus
		conv := runtime.DefaultUnstructuredConverter
		if err := conv.FromUnstructured(fromJSON(t, c.spec), &spec); err != nil {
			t.Fatal(err)
		}
		if err := conv.FromUnstructured(fromJSON(t, c.status), &status); err != nil {
			t.Fatal(err)
		}
		if got := hpaMetrics([]autoscalingv2.MetricSpec{spec}, []autoscalingv2.MetricStatus{status}); got != c.want {
			t.Errorf("%s: %q, want %q", c.name, got, c.want)
		}
	}
	if got := hpaMetrics(make([]autoscalingv2.MetricSpec, 1), nil); got != " ?/?" {
		t.Errorf("no status: %q", got)
	}
}
