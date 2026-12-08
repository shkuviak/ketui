import { describe, expect, it } from "vitest";
import { create } from "@bufbuild/protobuf";
import { GraphSchema } from "../../gen/ketui/v1/types_pb";
import { pruneRedundantEdges } from "./graphPrune";

const node = (uid: string, kind: string, owner?: string) => ({
  summary: { ref: { uid, name: uid, kind: { kind } }, owners: owner ? [{ uid: owner, controller: true }] : [] },
});
const edge = (fromUid: string, relation: string, toUid: string) => ({ fromUid, toUid, relation });

describe("pruneRedundantEdges (mirrors graph_prune.go)", () => {
  it("drops shortcut pod edges and workload volume edges already shown via pods", () => {
    const g = create(GraphSchema, {
      nodes: [node("d", "Deployment"), node("rs", "ReplicaSet", "d"), node("p1", "Pod", "rs"), node("p2", "Pod", "rs"),
        node("cm", "ConfigMap"), node("sec", "Secret"), node("other", "Pod"), node("cm2", "ConfigMap")],
      edges: [edge("d", "owned", "rs"), edge("rs", "owned", "p1"), edge("rs", "owned", "p2"),
        edge("d", "pods", "p1"), edge("p2", "pods", "d"), edge("d", "configmaps", "cm"), edge("p1", "configmaps", "cm"),
        edge("sec", "secrets", "d"), edge("other", "secrets", "sec"), edge("d", "configmaps", "cm2"), edge("rs", "pods", "other")],
    });
    const got = pruneRedundantEdges(g).edges.map((e) => `${e.fromUid}-${e.relation}->${e.toUid}`);
    expect(got).toEqual(["d-owned->rs", "rs-owned->p1", "rs-owned->p2", "p1-configmaps->cm",
      "sec-secrets->d", "other-secrets->sec", "d-configmaps->cm2", "rs-pods->other"]);
  });
});
