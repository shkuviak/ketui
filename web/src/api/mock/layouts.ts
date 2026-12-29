// Layouts of the mock Backend (technical-specs §5.1): built-in presets, user presets kept in
// localStorage (the mock's layouts.yaml), merging, Save / Delete with the Backend's validation.
import { create, toJson, fromJson, type JsonValue } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { GetLayoutsResponseSchema, LayoutNodeSchema, LayoutPresetSchema, LayoutSchema, type GetLayoutsResponse, type Layout, type LayoutNode, type LayoutPreset } from "../../gen/ketui/v1/services_pb";
import { KindRefSchema, type KindRef } from "../../gen/ketui/v1/types_pb";
import contractLayouts from "../../../../testdata/contract/builtin-layouts.json";
import { drivesNext, issueText, leaves, treeFromJson, updatePane, validate, validatePresetName } from "../../features/layout/tree";
import { RELATION_NAMES } from "./kinds";

/** The Backend's built-in presets, by `group/kind`. */
const BUILTIN: Record<string, Array<{ name: string; root: unknown }>> = contractLayouts;

const kindRef = (group: string, kind: string): KindRef => create(KindRefSchema, { group, kind });
const keyOf = (k: { group: string; kind: string } | undefined) => `${k?.group ?? ""}/${k?.kind ?? ""}`;

/** `apps/Deployment`, `v1/Pod`, or `default` (error messages). */
export function kindText(k: { group: string; kind: string } | undefined): string {
  if (!k?.kind) return "default";
  return `${k.group || "v1"}/${k.kind}`;
}

function builtinPresets(k: { group: string; kind: string }): LayoutPreset[] {
  return (BUILTIN[keyOf(k)] ?? []).map((p) => create(LayoutPresetSchema, { name: p.name, root: treeFromJson(p.root), builtin: true }));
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
  const presets = builtinPresets(k);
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
  for (const id of Object.keys(BUILTIN)) {
    const [group, kind] = id.split("/");
    kinds.set(id, { group, kind });
  }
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
