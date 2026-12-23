// Layouts of the mock Backend (technical-specs §5.1): built-in presets, user presets kept in
// localStorage (the mock's layouts.yaml), merging, Save / Delete with the Backend's validation.
import { create, toJson, fromJson, type JsonValue } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { GetLayoutsResponseSchema, LayoutNodeSchema, LayoutPresetSchema, LayoutSchema, type GetLayoutsResponse, type Layout, type LayoutNode, type LayoutPreset } from "../../gen/ketui/v1/services_pb";
import { KindRefSchema, type KindRef } from "../../gen/ketui/v1/types_pb";
import { drivesNext, issueText, leaves, mkPane, mkSplit, updatePane, validate, validatePresetName } from "../../features/layout/tree";
import { RELATION_NAMES } from "./kinds";

type Spec = { group: string; kind: string; overview: () => LayoutNode; debug?: () => LayoutNode };

const P = () => mkPane({ id: "main", view: "primary" });
const rel = (relation: string) => mkPane({ id: relation, view: "relation", relation });

/** P 60 | (a / b) */
const two = (a: LayoutNode, b: LayoutNode, sa: number, sb: number, left = 60) => mkSplit("row", [left, 100 - left], [P(), mkSplit("column", [sa, sb], [a, b])]);
const podsEvents = () => two(rel("pods"), rel("events"), 55, 45);
const podsLogs = () => two(rel("pods"), mkPane({ id: "logs", view: "logs" }), 35, 65, 45);
const ownedEvents = () => two(rel("owned"), rel("events"), 55, 45);

/** Built-in presets, exactly as in technical-specs §5.1 (pane ids: `main` for P, else the relation or view name). */
const BUILTIN: Spec[] = [
  ...["Deployment", "StatefulSet", "DaemonSet", "ReplicaSet"].map((kind) => ({ group: "apps", kind, overview: podsEvents, debug: podsLogs })),
  {
    group: "",
    kind: "Pod",
    overview: () => two(mkPane({ id: "containers", view: "containers" }), rel("events"), 50, 50),
    debug: () =>
      mkSplit("row", [45, 55], [P(), mkSplit("column", [25, 50, 25], [mkPane({ id: "containers", view: "containers" }), mkPane({ id: "logs", view: "logs" }), rel("events")])]),
  },
  { group: "", kind: "Service", overview: podsEvents, debug: podsLogs },
  { group: "", kind: "Node", overview: podsEvents, debug: () => two(rel("pods"), mkPane({ id: "metrics", view: "metrics" }), 50, 50, 45) },
  ...["ConfigMap", "Secret"].map((kind) => ({ group: "", kind, overview: () => mkSplit("row", [60, 40], [P(), rel("pods")]) })),
  { group: "", kind: "PersistentVolumeClaim", overview: () => two(rel("pods"), rel("pv"), 50, 50) },
  { group: "batch", kind: "Job", overview: podsEvents, debug: podsLogs },
  { group: "batch", kind: "CronJob", overview: ownedEvents },
  { group: "autoscaling", kind: "HorizontalPodAutoscaler", overview: () => two(rel("target"), rel("events"), 35, 65) },
  ...["HTTPRoute", "GRPCRoute", "TLSRoute"].map((kind) => ({
    group: "gateway.networking.k8s.io",
    kind,
    overview: () => mkSplit("row", [60, 40], [P(), mkSplit("column", [40, 25, 35], [rel("policies"), rel("backends"), rel("events")])]),
  })),
  { group: "", kind: "", overview: ownedEvents },
];

const kindRef = (group: string, kind: string): KindRef => create(KindRefSchema, { group, kind });
const keyOf = (k: { group: string; kind: string } | undefined) => `${k?.group ?? ""}/${k?.kind ?? ""}`;

/** `apps/Deployment`, `v1/Pod`, or `default` (error messages). */
export function kindText(k: { group: string; kind: string } | undefined): string {
  if (!k?.kind) return "default";
  return `${k.group || "v1"}/${k.kind}`;
}

function builtinPresets(spec: Spec): LayoutPreset[] {
  const out = [create(LayoutPresetSchema, { name: "overview", root: spec.overview(), builtin: true })];
  if (spec.debug) out.push(create(LayoutPresetSchema, { name: "debug", root: spec.debug(), builtin: true }));
  return out;
}

// ---------- user presets (the mock's layouts.yaml) ----------

const STORE_KEY = "ketui.mock.layouts";
interface UserLayout {
  kind: { group: string; kind: string };
  presets: Array<{ name: string; root: JsonValue }>;
}
let user: UserLayout[] | undefined;

function loadUser(): UserLayout[] {
  if (user) return user;
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(STORE_KEY) : null;
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    user = Array.isArray(parsed) ? (parsed as UserLayout[]) : [];
  } catch {
    user = [];
  }
  return user;
}

function saveUser(): void {
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(STORE_KEY, JSON.stringify(user ?? []));
  } catch {
    /* ignore quota / privacy mode */
  }
}

/** Forget user presets (tests). */
export function resetUserLayouts(): void {
  user = [];
  saveUser();
}

function userPresets(k: { group: string; kind: string }): Array<{ name: string; root: LayoutNode }> {
  const u = loadUser().find((l) => keyOf(l.kind) === keyOf(k));
  const out: Array<{ name: string; root: LayoutNode }> = [];
  for (const p of u?.presets ?? []) {
    try {
      out.push({ name: p.name, root: fromJson(LayoutNodeSchema, p.root) });
    } catch {
      /* a broken entry is skipped, like an invalid file keeps the previous Layouts */
    }
  }
  return out;
}

// ---------- merging ----------

function merged(k: { group: string; kind: string }): Layout | undefined {
  const spec = BUILTIN.find((s) => s.group === k.group && s.kind === k.kind);
  const presets = spec ? builtinPresets(spec) : [];
  for (const up of userPresets(k)) {
    const i = presets.findIndex((p) => p.name === up.name);
    if (i >= 0 && presets[i].builtin) presets[i] = create(LayoutPresetSchema, { name: up.name, root: up.root, builtin: false, overridden: true });
    else if (i < 0) presets.push(create(LayoutPresetSchema, { name: up.name, root: up.root }));
  }
  if (!presets.length) return undefined;
  for (const p of presets) p.root = withDrivesNext(p.root);
  return create(LayoutSchema, { kind: kindRef(k.group, k.kind), builtin: presets.every((p) => p.builtin), presets });
}

/** `drives_next` is derived: some other Pane has this Pane as its source. */
function withDrivesNext(root: LayoutNode | undefined): LayoutNode | undefined {
  let out = root;
  for (const p of leaves(root)) out = updatePane(out!, p.id, { drivesNext: drivesNext(root, p.id) });
  return out;
}

export function layoutsResponse(): GetLayoutsResponse {
  const kinds = new Map<string, { group: string; kind: string }>();
  for (const s of BUILTIN) kinds.set(keyOf(s), { group: s.group, kind: s.kind });
  for (const u of loadUser()) kinds.set(keyOf(u.kind), { group: u.kind.group, kind: u.kind.kind });
  const layouts = [...kinds.values()].map(merged).filter((l): l is Layout => !!l);
  return create(GetLayoutsResponseSchema, { layouts, loadError: "" });
}

// ---------- watchers ----------

const listeners = new Set<(r: GetLayoutsResponse) => void>();
export function onLayoutsChanged(fn: (r: GetLayoutsResponse) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
function notify(): void {
  const r = layoutsResponse();
  listeners.forEach((l) => l(r));
}

// ---------- Save / Delete ----------

function invalid(msg: string): ConnectError {
  return new ConnectError(msg, Code.InvalidArgument);
}

export function saveLayoutPreset(kind: KindRef | undefined, preset: LayoutPreset | undefined, createOnly: boolean): Layout {
  const k = { group: kind?.group ?? "", kind: kind?.kind ?? "" };
  if (!preset) throw invalid(`${kindText(k)}: missing preset`);
  const prefix = `${kindText(k)} preset "${preset.name}"`;
  const nameErr = validatePresetName(preset.name);
  if (nameErr) throw invalid(`${kindText(k)}: ${nameErr}`);
  const issues = validate(preset.root, { relations: RELATION_NAMES });
  if (issues.length) throw invalid(`${prefix}: ${issueText(issues[0])}`);
  const existing = merged(k)?.presets.find((p) => p.name === preset.name);
  if (createOnly && existing) throw new ConnectError(`${prefix} already exists`, Code.AlreadyExists);

  const list = loadUser();
  let u = list.find((l) => keyOf(l.kind) === keyOf(k));
  if (!u) list.push((u = { kind: k, presets: [] }));
  const entry = { name: preset.name, root: toJson(LayoutNodeSchema, preset.root!) };
  const i = u.presets.findIndex((p) => p.name === preset.name);
  if (i >= 0) u.presets[i] = entry;
  else u.presets.push(entry);
  saveUser();
  notify();
  return merged(k)!;
}

export function deleteLayoutPreset(kind: KindRef | undefined, name: string): Layout {
  const k = { group: kind?.group ?? "", kind: kind?.kind ?? "" };
  const prefix = `${kindText(k)} preset "${name}"`;
  const cur = merged(k)?.presets.find((p) => p.name === name);
  if (!cur) throw new ConnectError(`${prefix} not found`, Code.NotFound);
  if (cur.builtin) throw new ConnectError(`${prefix} is built-in and cannot be deleted`, Code.FailedPrecondition);
  const list = loadUser();
  const u = list.find((l) => keyOf(l.kind) === keyOf(k));
  if (u) {
    u.presets = u.presets.filter((p) => p.name !== name);
    if (!u.presets.length) list.splice(list.indexOf(u), 1);
  }
  saveUser();
  notify();
  return merged(k) ?? create(LayoutSchema, { kind: kindRef(k.group, k.kind), builtin: true, presets: [] });
}
