package kube

import (
	"fmt"
	"strconv"
	"strings"

	autoscalingv2 "k8s.io/api/autoscaling/v2"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"

	ketuiv1 "ketui/gen/ketui/v1"
)

// noValue stands for a metric the HPA has no value of.
const noValue = "?"

func summarizeHPA(s *ketuiv1.Summary, u *unstructured.Unstructured) error {
	o, err := fromUnstructured[autoscalingv2.HorizontalPodAutoscaler](u)
	if err != nil {
		return err
	}
	current, desired := o.Status.CurrentReplicas, o.Status.DesiredReplicas
	s.Health, s.Status = hpaHealth(conditionsAt(u.Object, "status", "conditions"), current, desired)
	s.Fields["target"] = o.Spec.ScaleTargetRef.Kind + "/" + o.Spec.ScaleTargetRef.Name
	s.Fields["metrics"] = hpaMetrics(o.Spec.Metrics, o.Status.CurrentMetrics)
	s.Fields["replicas"] = i32(current)
	if current != desired && s.Health != hUnknown && s.Health != hError { // else it wants nothing
		s.Fields["replicas"] += " → " + i32(desired)
	}
	s.Fields["min"] = i32(replicasOr1(o.Spec.MinReplicas))
	s.Fields["max"] = i32(o.Spec.MaxReplicas)
	s.Fields["status"] = s.Status
	return nil
}

// hpaHealth is what the HPA is doing, from the conditions its controller sets.
func hpaHealth(cs conditions, current, desired int32) (ketuiv1.Health, string) {
	if cs["ScalingActive"].reason == "ScalingDisabled" { // its target was scaled to 0 by hand
		return hUnknown, "Disabled"
	}
	if reason, failed := cs.failed("AbleToScale", "ScalingActive"); failed {
		return hError, reason
	}
	switch {
	case cs.is("ScalingLimited", "True") && cs["ScalingLimited"].reason == "TooManyReplicas":
		return hWarning, "At max"
	case desired > current:
		return hProgressing, "Scaling up"
	case desired < current:
		return hProgressing, "Scaling down"
	case len(cs) == 0 && current == 0: // its controller hasn't seen it yet
		return hProgressing, "Pending"
	}
	return hOK, "OK"
}

// hpaMetrics are the metrics of an HPA as `name current/target`. The controller reports them in the
// order of the spec, and leaves an empty one where it has no value.
func hpaMetrics(specs []autoscalingv2.MetricSpec, statuses []autoscalingv2.MetricStatus) string {
	var out []string
	for i, spec := range specs {
		name, target := metricTarget(spec)
		now := noValue
		if i < len(statuses) {
			if n, v := metricValue(statuses[i]); n == name {
				now = quantityOf(name, v, target.Type)
			}
		}
		out = append(out, fmt.Sprintf("%s %s/%s", name, now, quantityOf(name, targetValue(target), target.Type)))
	}
	return strings.Join(out, ", ")
}

// metricTarget is the name of a metric, and what the HPA aims at.
func metricTarget(m autoscalingv2.MetricSpec) (string, autoscalingv2.MetricTarget) {
	switch {
	case m.Resource != nil:
		return string(m.Resource.Name), m.Resource.Target
	case m.ContainerResource != nil:
		return containerMetric(m.ContainerResource.Container, m.ContainerResource.Name), m.ContainerResource.Target
	case m.Pods != nil:
		return m.Pods.Metric.Name, m.Pods.Target
	case m.Object != nil:
		return m.Object.Metric.Name, m.Object.Target
	case m.External != nil:
		return m.External.Metric.Name, m.External.Target
	}
	return string(m.Type), autoscalingv2.MetricTarget{}
}

// metricValue is the name of a metric, named as metricTarget does, and its current value.
func metricValue(m autoscalingv2.MetricStatus) (string, autoscalingv2.MetricValueStatus) {
	switch {
	case m.Resource != nil:
		return string(m.Resource.Name), m.Resource.Current
	case m.ContainerResource != nil:
		return containerMetric(m.ContainerResource.Container, m.ContainerResource.Name), m.ContainerResource.Current
	case m.Pods != nil:
		return m.Pods.Metric.Name, m.Pods.Current
	case m.Object != nil:
		return m.Object.Metric.Name, m.Object.Current
	case m.External != nil:
		return m.External.Metric.Name, m.External.Current
	}
	return "", autoscalingv2.MetricValueStatus{}
}

func containerMetric(container string, name corev1.ResourceName) string {
	return string(name) + "[" + container + "]"
}

func targetValue(t autoscalingv2.MetricTarget) autoscalingv2.MetricValueStatus {
	return autoscalingv2.MetricValueStatus{Value: t.Value, AverageValue: t.AverageValue, AverageUtilization: t.AverageUtilization}
}

// quantityOf is a value in the terms of the target: a percentage, an average per pod or a total.
func quantityOf(metric string, v autoscalingv2.MetricValueStatus, as autoscalingv2.MetricTargetType) string {
	switch {
	case as == autoscalingv2.UtilizationMetricType && v.AverageUtilization != nil:
		return i32(*v.AverageUtilization) + "%"
	case as == autoscalingv2.AverageValueMetricType && v.AverageValue != nil:
		return shortQuantity(metric, *v.AverageValue)
	case as == autoscalingv2.ValueMetricType && v.Value != nil:
		return shortQuantity(metric, *v.Value)
	}
	return noValue
}

// shortQuantity writes a quantity as people do: measured ones come in thousandths ("33333m") and
// memory in bytes.
func shortQuantity(metric string, q resource.Quantity) string {
	if strings.HasPrefix(metric, string(corev1.ResourceMemory)) {
		v := q.AsApproximateFloat64()
		for _, unit := range []struct {
			name string
			size float64
		}{{"Gi", 1 << 30}, {"Mi", 1 << 20}, {"Ki", 1 << 10}} {
			if v >= unit.size {
				return oneDecimal(v/unit.size) + unit.name
			}
		}
	}
	if s := q.String(); !strings.HasSuffix(s, "m") || q.MilliValue() < 1000 {
		return s
	}
	return oneDecimal(q.AsApproximateFloat64())
}

func oneDecimal(v float64) string {
	return strings.TrimSuffix(strconv.FormatFloat(v, 'f', 1, 64), ".0")
}
