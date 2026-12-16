package kube

import (
	"k8s.io/apimachinery/pkg/runtime/schema"

	ketuiv1 "ketui/gen/ketui/v1"
)

// knownCapabilities are the capabilities of the kinds KETUI has dedicated handlers for. Scale is
// not listed: it follows the scale subresource, so custom resources that have one get it too.
var knownCapabilities = map[schema.GroupKind][]ketuiv1.Capability{
	{Kind: "Pod"}:     {ketuiv1.Capability_CAPABILITY_LOGS, ketuiv1.Capability_CAPABILITY_EXEC, ketuiv1.Capability_CAPABILITY_DEBUG, ketuiv1.Capability_CAPABILITY_PORT_FORWARD},
	{Kind: "Node"}:    {ketuiv1.Capability_CAPABILITY_DEBUG, ketuiv1.Capability_CAPABILITY_NODE_MAINTENANCE},
	{Kind: "Secret"}:  {ketuiv1.Capability_CAPABILITY_DECODE},
	{Kind: "Service"}: {ketuiv1.Capability_CAPABILITY_PORT_FORWARD},

	{Group: "apps", Kind: "Deployment"}:  {ketuiv1.Capability_CAPABILITY_LOGS, ketuiv1.Capability_CAPABILITY_RESTART, ketuiv1.Capability_CAPABILITY_ROLLBACK, ketuiv1.Capability_CAPABILITY_PORT_FORWARD},
	{Group: "apps", Kind: "StatefulSet"}: {ketuiv1.Capability_CAPABILITY_LOGS, ketuiv1.Capability_CAPABILITY_RESTART, ketuiv1.Capability_CAPABILITY_ROLLBACK, ketuiv1.Capability_CAPABILITY_PORT_FORWARD},
	{Group: "apps", Kind: "DaemonSet"}:   {ketuiv1.Capability_CAPABILITY_LOGS, ketuiv1.Capability_CAPABILITY_RESTART, ketuiv1.Capability_CAPABILITY_ROLLBACK, ketuiv1.Capability_CAPABILITY_PORT_FORWARD},
	{Group: "apps", Kind: "ReplicaSet"}:  {ketuiv1.Capability_CAPABILITY_LOGS, ketuiv1.Capability_CAPABILITY_PORT_FORWARD},
	{Group: "batch", Kind: "Job"}:        {ketuiv1.Capability_CAPABILITY_LOGS},
	{Group: "batch", Kind: "CronJob"}:    {ketuiv1.Capability_CAPABILITY_LOGS, ketuiv1.Capability_CAPABILITY_CRONJOB},

	{Group: "networking.k8s.io", Kind: "Ingress"}:           {ketuiv1.Capability_CAPABILITY_OPEN_URL},
	{Group: "gateway.networking.k8s.io", Kind: "HTTPRoute"}: {ketuiv1.Capability_CAPABILITY_OPEN_URL},
}

// builtinSubresources are the subresources of the built-in kinds that matter for capabilities,
// for when a built-in kind is described without discovery.
var builtinSubresources = map[schema.GroupKind]map[string]bool{
	{Group: "apps", Kind: "Deployment"}:  {"scale": true},
	{Group: "apps", Kind: "StatefulSet"}: {"scale": true},
	{Group: "apps", Kind: "ReplicaSet"}:  {"scale": true},
}

// capabilitiesOf says what KETUI can do with objects of a kind: the known capabilities of the
// kind, plus scale when discovery lists a scale subresource for it.
func capabilitiesOf(gk schema.GroupKind, subresources map[string]bool) []ketuiv1.Capability {
	known := knownCapabilities[gk]
	out := make([]ketuiv1.Capability, 0, len(known)+1)
	out = append(out, known...)
	if subresources["scale"] {
		out = append(out, ketuiv1.Capability_CAPABILITY_SCALE)
	}
	return out
}
