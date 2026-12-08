package kube

import (
	"strings"

	ketuiv1 "ketui/gen/ketui/v1"
)

const (
	hUnknown     = ketuiv1.Health_HEALTH_UNSPECIFIED
	hOK          = ketuiv1.Health_HEALTH_OK
	hProgressing = ketuiv1.Health_HEALTH_PROGRESSING
	hWarning     = ketuiv1.Health_HEALTH_WARNING
	hError       = ketuiv1.Health_HEALTH_ERROR
)

// severity orders Health values: OK < PROGRESSING < WARNING < ERROR. UNSPECIFIED ranks lowest.
func severity(h ketuiv1.Health) int {
	switch h {
	case hOK:
		return 1
	case hProgressing:
		return 2
	case hWarning:
		return 3
	case hError:
		return 4
	}
	return 0
}

func worst(a, b ketuiv1.Health) ketuiv1.Health {
	if severity(b) > severity(a) {
		return b
	}
	return a
}

// podRestartWarning: more than this many restarts makes a Pod WARNING.
const podRestartWarning = 5

// isErrorReason reports container/pod reasons that mean the Pod is broken.
func isErrorReason(reason string) bool {
	reason = strings.TrimPrefix(reason, "Init:")
	switch reason {
	case "CrashLoopBackOff", "ImagePullBackOff", "OOMKilled", "Error", "Failed", "ContainerCannotRun",
		"InvalidImageName", "CreateContainerConfigError", "CreateContainerError", "RunContainerError",
		"PreStartHookError", "PostStartHookError", "DeadlineExceeded", "Evicted", "NodeLost", "UnexpectedAdmissionError":
		return true
	}
	return strings.HasPrefix(reason, "Err") || strings.HasPrefix(reason, "ExitCode:") || strings.HasPrefix(reason, "Signal:")
}

// workloadHealth implements the workload rules: a rollout in progress → PROGRESSING,
// ready = desired → OK, 0 ready with desired > 0 → ERROR, otherwise WARNING.
func workloadHealth(desired, ready int32, rolloutInProgress bool) ketuiv1.Health {
	switch {
	case rolloutInProgress:
		return hProgressing
	case ready == desired:
		return hOK
	case ready == 0 && desired > 0:
		return hError
	default:
		return hWarning
	}
}
