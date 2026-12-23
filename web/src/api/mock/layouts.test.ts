import { beforeEach, describe, expect, it } from "vitest";
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError, createClient } from "@connectrpc/connect";
import { LayoutPresetSchema, StateService, type GetLayoutsResponse } from "../../gen/ketui/v1/services_pb";
import { KindRefSchema } from "../../gen/ketui/v1/types_pb";
import { effectiveSource, leaves, mkPane, mkSplit, type Dir } from "../../features/layout/tree";
import type { LayoutNode } from "../../gen/ketui/v1/services_pb";
import { createMockTransport } from "./index";
import { resetUserLayouts } from "./layouts";

const state = createClient(StateService, createMockTransport());
const DEPLOY = create(KindRefSchema, { group: "apps", version: "v1", kind: "Deployment" });
const P = () => mkPane({ id: "main", view: "primary" });
const S = (dir: Dir, sizes: number[], ...children: LayoutNode[]) => mkSplit(dir, sizes, children);

async function code(p: Promise<unknown>): Promise<[Code | undefined, string]> {
  try {
    await p;
  } catch (e) {
    const err = ConnectError.from(e);
    return [err.code, err.rawMessage];
  }
  return [undefined, ""];
}

/** Compact form of a preset: `P 60 | (pods 55 / events 45)`. */
function shape(n: LayoutNode | undefined): string {
  if (n?.node.case === "pane") {
    const p = n.node.value;
    return p.view === "primary" ? "P" : p.view === "relation" ? p.relation : p.view;
  }
  if (n?.node.case !== "split") return "?";
  const s = n.node.value;
  const sep = s.direction === 1 ? " | " : " / ";
  return s.children.map((c, i) => {
    const inner = shape(c);
    return `${c.node.case === "split" ? `(${inner})` : inner} ${s.sizes[i]}`;
  }).join(sep);
}

beforeEach(() => resetUserLayouts());

describe("mock layouts", () => {
  it("ships the built-in presets of technical-specs §5.1", async () => {
    const { layouts } = await state.getLayouts({});
    const get = (group: string, kind: string) => layouts.find((l) => (l.kind?.group ?? "") === group && (l.kind?.kind ?? "") === kind)!;
    const table = (group: string, kind: string) => get(group, kind).presets.map((p) => `${p.name}: ${shape(p.root)}`);
    for (const k of ["Deployment", "StatefulSet", "DaemonSet", "ReplicaSet"]) {
      expect(table("apps", k)).toEqual(["overview: P 60 | (pods 55 / events 45) 40", "debug: P 45 | (pods 35 / logs 65) 55"]);
    }
    expect(table("", "Pod")).toEqual(["overview: P 60 | (containers 50 / events 50) 40", "debug: P 45 | (containers 25 / logs 50 / events 25) 55"]);
    expect(table("", "Service")).toEqual(["overview: P 60 | (pods 55 / events 45) 40", "debug: P 45 | (pods 35 / logs 65) 55"]);
    expect(table("", "Node")).toEqual(["overview: P 60 | (pods 55 / events 45) 40", "debug: P 45 | (pods 50 / metrics 50) 55"]);
    expect(table("", "ConfigMap")).toEqual(["overview: P 60 | pods 40"]);
    expect(table("", "Secret")).toEqual(["overview: P 60 | pods 40"]);
    expect(table("", "PersistentVolumeClaim")).toEqual(["overview: P 60 | (pods 50 / pv 50) 40"]);
    expect(table("batch", "Job")).toEqual(["overview: P 60 | (pods 55 / events 45) 40", "debug: P 45 | (pods 35 / logs 65) 55"]);
    expect(table("batch", "CronJob")).toEqual(["overview: P 60 | (owned 55 / events 45) 40"]);
    expect(table("autoscaling", "HorizontalPodAutoscaler")).toEqual(["overview: P 60 | (target 35 / events 65) 40"]);
    for (const k of ["HTTPRoute", "GRPCRoute", "TLSRoute"]) {
      expect(table("gateway.networking.k8s.io", k)).toEqual(["overview: P 60 | (policies 40 / backends 25 / events 35) 40"]);
    }
    expect(table("", "")).toEqual(["overview: P 60 | (owned 55 / events 45) 40"]);
    expect(layouts.every((l) => l.builtin && l.presets.every((p) => p.builtin && !p.overridden))).toBe(true);
    // No explicit sources: events under pods follows the selected pod, debug logs follow pods / containers.
    const dep = get("apps", "Deployment");
    expect(leaves(dep.presets[0].root).every((p) => !p.source)).toBe(true);
    expect(effectiveSource(dep.presets[0].root, "events")).toBe("pods");
    expect(effectiveSource(dep.presets[1].root, "logs")).toBe("pods");
    expect(effectiveSource(get("", "Pod").presets[1].root, "logs")).toBe("containers");
  });

  it("saves a new preset, pushes it to WatchLayouts and persists it", async () => {
    const ac = new AbortController();
    const it = state.watchLayouts({}, { signal: ac.signal })[Symbol.asyncIterator]();
    const first = (await it.next()).value as GetLayoutsResponse;
    expect(first.layouts.find((l) => l.kind?.kind === "Deployment")!.presets).toHaveLength(2);

    const root = S("row", [50, 50], P(), mkPane({ id: "yaml", view: "yaml" }));
    const res = await state.saveLayoutPreset({ kind: DEPLOY, preset: create(LayoutPresetSchema, { name: "mine", root }), create: true });
    expect(res.layout?.presets.map((p) => p.name)).toEqual(["overview", "debug", "mine"]);
    expect(res.layout?.builtin).toBe(false);

    const pushed = (await it.next()).value as GetLayoutsResponse;
    expect(pushed.layouts.find((l) => l.kind?.kind === "Deployment")!.presets.map((p) => p.name)).toEqual(["overview", "debug", "mine"]);
    ac.abort();

    expect(JSON.parse(localStorage.getItem("ketui.mock.layouts") ?? "[]")[0].presets[0].name).toBe("mine");
    // create=true on a taken name → AlreadyExists; create=false replaces.
    expect((await code(state.saveLayoutPreset({ kind: DEPLOY, preset: create(LayoutPresetSchema, { name: "mine", root }), create: true })))[0]).toBe(Code.AlreadyExists);
    expect((await code(state.saveLayoutPreset({ kind: DEPLOY, preset: create(LayoutPresetSchema, { name: "debug", root }), create: true })))[0]).toBe(Code.AlreadyExists);
    await state.saveLayoutPreset({ kind: DEPLOY, preset: create(LayoutPresetSchema, { name: "mine", root: P() }) });
    const { layouts } = await state.getLayouts({});
    expect(shape(layouts.find((l) => l.kind?.kind === "Deployment")!.presets[2].root)).toBe("P");
  });

  it("overrides a built-in preset and deleting the override restores it", async () => {
    const root = S("row", [70, 30], P(), mkPane({ id: "pods", view: "relation", relation: "pods" }));
    const saved = await state.saveLayoutPreset({ kind: DEPLOY, preset: create(LayoutPresetSchema, { name: "overview", root }) });
    const ov = saved.layout!.presets[0];
    expect([ov.name, ov.builtin, ov.overridden, shape(ov.root)]).toEqual(["overview", false, true, "P 70 | pods 30"]);

    const back = await state.deleteLayoutPreset({ kind: DEPLOY, name: "overview" });
    const restored = back.layout!.presets[0];
    expect([restored.builtin, restored.overridden, shape(restored.root)]).toEqual([true, false, "P 60 | (pods 55 / events 45) 40"]);
    expect(back.layout?.builtin).toBe(true);
  });

  it("refuses to delete a built-in, deletes user presets", async () => {
    expect(await code(state.deleteLayoutPreset({ kind: DEPLOY, name: "debug" }))).toEqual([Code.FailedPrecondition, 'apps/Deployment preset "debug" is built-in and cannot be deleted']);
    expect((await code(state.deleteLayoutPreset({ kind: DEPLOY, name: "nope" })))[0]).toBe(Code.NotFound);
    await state.saveLayoutPreset({ kind: DEPLOY, preset: create(LayoutPresetSchema, { name: "x", root: P() }), create: true });
    const res = await state.deleteLayoutPreset({ kind: DEPLOY, name: "x" });
    expect(res.layout?.presets.map((p) => p.name)).toEqual(["overview", "debug"]);
  });

  it("validates like the Backend: InvalidArgument with a readable message", async () => {
    const bad = S("row", [50, 50], P(), mkPane({ id: "logs", view: "logs", source: "pod" }));
    expect(await code(state.saveLayoutPreset({ kind: DEPLOY, preset: create(LayoutPresetSchema, { name: "debug", root: bad }) }))).toEqual([
      Code.InvalidArgument,
      'apps/Deployment preset "debug": pane "logs": unknown source "pod"',
    ]);
    const unknownRel = S("row", [50, 50], P(), mkPane({ id: "x", view: "relation", relation: "friends" }));
    expect((await code(state.saveLayoutPreset({ kind: DEPLOY, preset: create(LayoutPresetSchema, { name: "a", root: unknownRel }) })))[1]).toBe('apps/Deployment preset "a": pane "x": unknown relation "friends"');
    expect((await code(state.saveLayoutPreset({ kind: DEPLOY, preset: create(LayoutPresetSchema, { name: "Bad Name", root: P() }) })))).toEqual([
      Code.InvalidArgument,
      'apps/Deployment: invalid preset name "Bad Name": use 1–32 of a-z, 0-9 and -',
    ]);
    expect((await code(state.saveLayoutPreset({ kind: create(KindRefSchema, {}), preset: create(LayoutPresetSchema, { name: "x", root: mkPane({ id: "a", view: "yaml" }) }) })))[1]).toBe(
      'default preset "x": layout: needs exactly one primary pane, has none',
    );
  });
});
