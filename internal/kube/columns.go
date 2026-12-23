package kube

import (
	"fmt"
	"strings"
	"sync"

	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/util/jsonpath"

	ketuiv1 "ketui/gen/ketui/v1"
)

// Column keys shared across kinds.
const colAge = "age"

func col(key, title string, t ketuiv1.ColumnType, prio int32) *ketuiv1.Column {
	return &ketuiv1.Column{Key: key, Title: title, Type: t, Priority: prio}
}

const (
	tStr = ketuiv1.ColumnType_COLUMN_TYPE_STRING
	tNum = ketuiv1.ColumnType_COLUMN_TYPE_NUMBER
	tAge = ketuiv1.ColumnType_COLUMN_TYPE_AGE
	tQty = ketuiv1.ColumnType_COLUMN_TYPE_QUANTITY
)

func ageCol() *ketuiv1.Column { return col(colAge, "Age", tAge, 0) }

// typedColumns are the Columns of the kinds that have a typed Summary.
var typedColumns = map[schema.GroupKind][]*ketuiv1.Column{
	{Group: "", Kind: "Pod"}: {
		col("ready", "Ready", tStr, 0), col("status", "Status", tStr, 0), col("restarts", "Restarts", tNum, 0),
		col("node", "Node", tStr, 1), col("ip", "IP", tStr, 2), ageCol(),
	},
	{Group: "apps", Kind: "Deployment"}: {
		col("ready", "Ready", tStr, 0), col("updated", "Up-to-date", tNum, 1), col("available", "Available", tNum, 1), ageCol(),
	},
	{Group: "apps", Kind: "ReplicaSet"}: {
		col("desired", "Desired", tNum, 0), col("current", "Current", tNum, 1), col("ready", "Ready", tNum, 0), ageCol(),
	},
	{Group: "apps", Kind: "StatefulSet"}: {
		col("ready", "Ready", tStr, 0), ageCol(),
	},
	{Group: "apps", Kind: "DaemonSet"}: {
		col("desired", "Desired", tNum, 0), col("current", "Current", tNum, 1), col("ready", "Ready", tNum, 0),
		col("updated", "Up-to-date", tNum, 2), col("available", "Available", tNum, 2), ageCol(),
	},
	{Group: "batch", Kind: "Job"}: {
		col("status", "Status", tStr, 0), col("completions", "Completions", tStr, 0), col("duration", "Duration", tStr, 1), ageCol(),
	},
	{Group: "batch", Kind: "CronJob"}: {
		col("schedule", "Schedule", tStr, 0), col("suspend", "Suspend", tStr, 1), col("active", "Active", tNum, 0),
		col("last_schedule", "Last Schedule", tAge, 1), ageCol(),
	},
	{Group: "", Kind: "Service"}: {
		col("type", "Type", tStr, 0), col("cluster_ip", "Cluster-IP", tStr, 1), col("external_ip", "External-IP", tStr, 1),
		col("ports", "Ports", tStr, 0), ageCol(),
	},
	{Group: "", Kind: "Node"}: {
		col("status", "Status", tStr, 0), col("roles", "Roles", tStr, 0), col("version", "Version", tStr, 1),
		col("internal_ip", "Internal-IP", tStr, 2), ageCol(),
	},
	{Group: "", Kind: "Namespace"}: {col("status", "Status", tStr, 0), ageCol()},
	{Group: "", Kind: "ConfigMap"}: {ageCol()}, // metadata only: no data
	{Group: "", Kind: "Secret"}:    {ageCol()}, // metadata only: no type, no data
	{Group: "", Kind: "PersistentVolumeClaim"}: {
		col("status", "Status", tStr, 0), col("volume", "Volume", tStr, 1), col("capacity", "Capacity", tQty, 0),
		col("access_modes", "Access Modes", tStr, 1), col("storage_class", "StorageClass", tStr, 2), ageCol(),
	},
	{Group: "", Kind: "PersistentVolume"}: {
		col("capacity", "Capacity", tQty, 0), col("access_modes", "Access Modes", tStr, 1), col("reclaim_policy", "Reclaim Policy", tStr, 2),
		col("status", "Status", tStr, 0), col("claim", "Claim", tStr, 0), col("storage_class", "StorageClass", tStr, 2), ageCol(),
	},
	{Group: "", Kind: "Event"}: {
		col("last_seen", "Last Seen", tAge, 0), col("type", "Type", tStr, 0), col("reason", "Reason", tStr, 0),
		col("object", "Object", tStr, 0), col("message", "Message", tStr, 0), col("count", "Count", tNum, 2),
	},
	{Group: "networking.k8s.io", Kind: "Ingress"}: {
		col("class", "Class", tStr, 1), col("hosts", "Hosts", tStr, 0), col("address", "Address", tStr, 1),
		col("ports", "Ports", tStr, 2), ageCol(),
	},
	gkHPA: {
		col("target", "Target", tStr, 1), col("metrics", "Metrics", tStr, 0), col("replicas", "Replicas", tNum, 0),
		col("min", "Min", tNum, 2), col("max", "Max", tNum, 2), col("status", "Status", tStr, 0), ageCol(),
	},
}

// printerColumn is one additionalPrinterColumn of a custom resource, compiled.
type printerColumn struct {
	key    string
	mu     sync.Mutex // jsonpath.JSONPath is not safe for concurrent use
	path   *jsonpath.JSONPath
	ctype  ketuiv1.ColumnType
	column *ketuiv1.Column
}

// crdColumn describes an additionalPrinterColumn as found in a CRD.
type crdColumn struct {
	Name     string
	Type     string
	JSONPath string
	Priority int32
}

// compilePrinterColumns turns additionalPrinterColumns into Columns (plus age, always).
// A column on .metadata.creationTimestamp is folded into age.
func compilePrinterColumns(cols []crdColumn) ([]*printerColumn, []*ketuiv1.Column) {
	var out []*printerColumn
	var columns []*ketuiv1.Column
	seen := map[string]bool{colAge: true}
	for _, c := range cols {
		if strings.TrimSpace(c.JSONPath) == ".metadata.creationTimestamp" {
			continue
		}
		key := columnKey(c.Name)
		if key == "" || seen[key] {
			continue
		}
		jp := jsonpath.New(key).AllowMissingKeys(true)
		if err := jp.Parse("{" + c.JSONPath + "}"); err != nil {
			continue
		}
		seen[key] = true
		ct := tStr
		switch c.Type {
		case "integer", "number":
			ct = tNum
		case "date":
			ct = tAge
		}
		column := col(key, c.Name, ct, c.Priority)
		out = append(out, &printerColumn{key: key, path: jp, ctype: ct, column: column})
		columns = append(columns, column)
	}
	columns = append(columns, ageCol())
	return out, columns
}

func columnKey(name string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(strings.TrimSpace(name)) {
		switch {
		case r >= 'a' && r <= 'z', r >= '0' && r <= '9':
			b.WriteRune(r)
		default:
			b.WriteRune('_')
		}
	}
	return b.String()
}

// eval evaluates the column on an unstructured object's content.
func (p *printerColumn) eval(obj map[string]any) string {
	p.mu.Lock()
	defer p.mu.Unlock()
	results, err := p.path.FindResults(obj)
	if err != nil {
		return ""
	}
	var parts []string
	for _, rs := range results {
		for _, r := range rs {
			if !r.IsValid() || !r.CanInterface() {
				continue
			}
			v := r.Interface()
			switch x := v.(type) {
			case nil:
				continue
			case string:
				parts = append(parts, x)
			case map[string]any, []any:
				parts = append(parts, compactJSON(x))
			default:
				parts = append(parts, fmt.Sprint(x))
			}
		}
	}
	return strings.Join(parts, ",")
}
