// In-browser mock Backend: a Connect router transport over fake clusters (VITE_MOCK=1).
import { create } from "@bufbuild/protobuf";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError, createRouterTransport, type ServiceImpl, type Transport } from "@connectrpc/connect";
import { SERVICES, type ServiceName } from "../services";

import {
  ConnectionState,
  ContextInfoSchema,
  ListContextsResponseSchema,
  StreamStatus_Code,
  WatchEvent_Type,
  WatchEventSchema,
  type ContextInfo,
  type GetLayoutsResponse,
  type ListContextsResponse,
  type WatchEvent,
} from "../../gen/ketui/v1/services_pb";
import { MetricSampleSchema, type Graph, type MetricSample, type ResourceRef, type Summary } from "../../gen/ketui/v1/types_pb";
import { listBuiltinKinds, listKinds, relationInfos, resolveKind } from "./kinds";
import { LogGen, logPods, nano } from "./logs";
import { buildGraph, related, relationFields } from "./relations";
import { searchWorld } from "./search";
import { watchProblems } from "./problems";
import { portForwardService } from "./portforward";
import { commandService } from "./commands";
import { nodeService } from "./nodes";
import { cronJobService } from "./cronjobs";
import { debugService } from "./debug";
import { urlService } from "./urls";
import { diagnosticsService } from "./diagnostics";
import { deleteLayoutPreset, layoutsResponse, onLayoutsChanged, saveLayoutPreset } from "./layouts";
import { buildWorld } from "./seed";
import { refOf, summarize } from "./summary";
import { Channel, guard, hashString, isBackendDown, latency, rng, setBackendDown, sleep } from "./util";
import { ApplyError, applyYaml, describe, jsonSchema, toYaml } from "./yaml";
import type { Change, Obj, World } from "./world";

/** The mock's implementation of every Backend service. */
type MockServices = { [K in ServiceName]: ServiceImpl<(typeof SERVICES)[K]> };

// ---------- contexts ----------

interface Ctx {
  name: string;
  cluster: string;
  user: string;
  defaultNamespace: string;
  current: boolean;
  protected: boolean;
  readOnly: boolean;
  /** Its own setting; undefined: the pattern decides. */
  ownProtected?: boolean;
  accent?: string;
  state: ConnectionState;
  error: string;
  metrics: boolean;
  authError: boolean;
  unreachable: boolean;
}

const CONTEXTS: Ctx[] = [
  { name: "staging", cluster: "gke_acme-staging_europe-west1_staging", user: "dev@corp", defaultNamespace: "payments", current: true, protected: false, readOnly: false, state: ConnectionState.UNSPECIFIED, error: "", metrics: true, authError: false, unreachable: false },
  { name: "prod-eu", cluster: "arn:aws:eks:eu-west-1:123456789012:cluster/prod-eu", user: "dev@corp", defaultNamespace: "payments", current: false, protected: true, readOnly: false, state: ConnectionState.UNSPECIFIED, error: "", metrics: true, authError: false, unreachable: false },
  { name: "prod-us", cluster: "gke_acme-prod_us-central1_prod-us", user: "dev@corp", defaultNamespace: "checkout", current: false, protected: true, readOnly: true, state: ConnectionState.UNSPECIFIED, error: "", metrics: true, authError: false, unreachable: false },
  { name: "dev-kind", cluster: "kind-dev", user: "kind-dev", defaultNamespace: "demo", current: false, protected: false, readOnly: false, state: ConnectionState.UNSPECIFIED, error: "", metrics: false, authError: false, unreachable: false },
  {
    name: "legacy-oidc", cluster: "legacy.k8s.acme.internal", user: "oidc-dev", defaultNamespace: "default", current: false, protected: false, readOnly: false,
    state: ConnectionState.AUTH_ERROR, error: "oidc: token expired at 2026-12-01T09:14:02Z; run `gcloud auth login` and retry", metrics: false, authError: true, unreachable: false,
  },
];

let protectPattern = "prod";
const applyProtection = () => CONTEXTS.forEach((c) => (c.protected = c.readOnly || (c.ownProtected ?? (!!protectPattern && new RegExp(protectPattern).test(c.name)))));

const ctxListeners = new Set<() => void>();
const notifyContexts = () => ctxListeners.forEach((l) => l());

function contextInfo(c: Ctx): ContextInfo {
  return create(ContextInfoSchema, { name: c.name, cluster: c.cluster, user: c.user, defaultNamespace: c.defaultNamespace, current: c.current, protected: c.protected, readOnly: c.readOnly, accent: c.accent ?? "", state: c.state, error: c.error });
}
function contextList(): ListContextsResponse {
  return create(ListContextsResponseSchema, { contexts: CONTEXTS.map(contextInfo), protectPattern });
}

function getCtx(name: string): Ctx {
  const c = CONTEXTS.find((x) => x.name === name);
  if (!c) throw new ConnectError(`context "${name}" not found in kubeconfig`, Code.NotFound);
  return c;
}

function requireAuth(c: Ctx): void {
  if (c.authError) throw new ConnectError(`context "${c.name}": ${c.error}`, Code.Unauthenticated);
}

function warm(c: Ctx): void {
  if (c.authError || c.state !== ConnectionState.UNSPECIFIED) return;
  c.state = ConnectionState.CONNECTING;
  notifyContexts();
  setTimeout(() => {
    c.state = c.unreachable ? ConnectionState.DEGRADED : ConnectionState.READY;
    notifyContexts();
  }, 400);
}

const worlds = new Map<string, World>();
function world(c: Ctx): World {
  let w = worlds.get(c.name);
  if (!w) worlds.set(c.name, (w = buildWorld(c.name)));
  return w;
}

function checkMutation(c: Ctx, ref: ResourceRef | undefined, confirmName: string): void {
  requireAuth(c);
  if (c.readOnly) throw new ConnectError("context is read-only", Code.PermissionDenied);
  if (c.protected && confirmName !== ref?.name) throw new ConnectError("confirmation required", Code.FailedPrecondition);
}

function findRef(w: World, ref: ResourceRef | undefined): Obj | undefined {
  if (!ref) return undefined;
  if (ref.uid) {
    const o = w.get(ref.uid);
    if (o) return o;
  }
  const def = resolveKind(ref.kind);
  if (!def) return undefined;
  return w.find(def.kind, ref.namespace, ref.name);
}

function mustFind(w: World, ref: ResourceRef | undefined): Obj {
  const o = findRef(w, ref);
  if (!o) {
    const def = resolveKind(ref?.kind);
    throw new ConnectError(`${def?.resource ?? ref?.kind?.kind ?? "resource"} "${ref?.name ?? ""}" not found`, Code.NotFound);
  }
  return o;
}

// ---------- watch helpers ----------

type Pred = (o: Obj) => boolean;

function parseLabelSelector(sel: string): Pred {
  const parts = sel.split(",").map((s) => s.trim()).filter(Boolean);
  const preds: Pred[] = parts.map((p) => {
    let m: RegExpMatchArray | null;
    if ((m = p.match(/^([^!=\s]+)\s*!=\s*(.*)$/))) {
      const [, k, v] = m;
      return (o) => o.labels[k] !== v;
    }
    if ((m = p.match(/^([^!=\s]+)\s*==?\s*(.*)$/))) {
      const [, k, v] = m;
      return (o) => o.labels[k] === v;
    }
    if ((m = p.match(/^!\s*(\S+)$/))) {
      const k = m[1];
      return (o) => !(k in o.labels);
    }
    if ((m = p.match(/^(\S+)\s+in\s+\(([^)]*)\)$/))) {
      const k = m[1];
      const vs = m[2].split(",").map((x) => x.trim());
      return (o) => vs.includes(o.labels[k]);
    }
    return (o) => p in o.labels;
  });
  return (o) => preds.every((f) => f(o));
}

function ev(type: WatchEvent_Type, summaries: Summary[] = []): WatchEvent {
  return create(WatchEventSchema, { type, summaries });
}
function statusEv(code: StreamStatus_Code, message: string): WatchEvent {
  return create(WatchEventSchema, { type: WatchEvent_Type.STATUS, status: { code, message } });
}

/** Fields added to the Summaries of a stream, by uid: what its Relation says about them. */
type ExtraFields = Map<string, Record<string, string>>;

function summaryWith(w: World, o: Obj, extra: ExtraFields | undefined): Summary {
  const s = summarize(w, o);
  const more = extra?.get(o.uid);
  return more ? { ...s, fields: { ...s.fields, ...more } } : s; // s is shared with the other streams
}

function pushSnapshot(ch: Channel<WatchEvent>, w: World, objs: Obj[], extra?: ExtraFields): void {
  for (let i = 0; i < objs.length; i += 500) ch.push(ev(WatchEvent_Type.ADDED, objs.slice(i, i + 500).map((o) => summaryWith(w, o, extra))));
  ch.push(ev(WatchEvent_Type.SYNCED));
}

/** Emit grouped ADDED / MODIFIED / DELETED events for one change batch. */
function pushDiff(ch: Channel<WatchEvent>, w: World, added: Obj[], modified: Obj[], deleted: Obj[], extra?: ExtraFields): void {
  if (added.length) ch.push(ev(WatchEvent_Type.ADDED, added.map((o) => summaryWith(w, o, extra))));
  if (modified.length) ch.push(ev(WatchEvent_Type.MODIFIED, modified.map((o) => summaryWith(w, o, extra))));
  if (deleted.length) ch.push(ev(WatchEvent_Type.DELETED, deleted.map((o) => summarize(w, o))));
}

/** Push RECONNECTING / OK status while the mock cluster is marked unreachable. */
function followReachability(ch: Channel<WatchEvent>, c: Ctx): void {
  let was = c.unreachable;
  const l = () => {
    if (c.unreachable === was) return;
    was = c.unreachable;
    ch.push(was ? statusEv(StreamStatus_Code.RECONNECTING, `Get "https://${c.cluster}/api": dial tcp: i/o timeout`) : statusEv(StreamStatus_Code.OK, ""));
  };
  ctxListeners.add(l);
  ch.finally(() => ctxListeners.delete(l));
  if (was) ch.push(statusEv(StreamStatus_Code.RECONNECTING, `Get "https://${c.cluster}/api": dial tcp: i/o timeout`));
}

// ---------- metrics ----------

interface MState {
  cpu: number;
  mem: number;
  baseCpu: number;
  baseMem: number;
  spiky: boolean;
  r: () => number;
}
const mstate = new Map<string, MState>();

function sample(w: World, o: Obj, time: Date): MetricSample {
  let s = mstate.get(o.uid);
  if (!s) {
    const r = rng(hashString(o.uid));
    let baseCpu: number, baseMem: number;
    if (o.kind === "Node") {
      baseCpu = o.node!.alloc.cpu * (0.15 + r() * 0.5);
      baseMem = o.node!.alloc.mem * (0.3 + r() * 0.5);
    } else {
      const p = o.pod!;
      baseCpu = Math.max(1, p.requests.cpu * (0.1 + r() * 0.9));
      baseMem = p.failure === "oom" ? p.limits.mem * 0.97 : p.requests.mem * (0.4 + r() * 0.8);
    }
    s = { cpu: baseCpu, mem: baseMem, baseCpu, baseMem, spiky: o.pod?.failure === "crash" || o.pod?.failure === "oom", r };
    mstate.set(o.uid, s);
  }
  const r = s.r;
  if (s.spiky) {
    s.cpu = r() < 0.35 ? s.baseCpu * (2 + r() * 3) : s.baseCpu * r() * 0.3;
    s.mem = s.baseMem * (0.3 + r() * 0.75);
  } else {
    s.cpu = Math.max(1, s.cpu + (s.baseCpu - s.cpu) * 0.2 + (r() - 0.5) * s.baseCpu * 0.35);
    s.mem = Math.max(1, s.mem + (s.baseMem - s.mem) * 0.1 + (r() - 0.5) * s.baseMem * 0.06);
  }
  return create(MetricSampleSchema, { ref: refOf(w, o), time: timestampFromDate(time), usage: { cpuMillis: BigInt(Math.round(s.cpu)), memoryBytes: BigInt(Math.round(s.mem)) } });
}

// ---------- state & layouts ----------

const STATE_KEY = "ketui.mock.state";
let uiState: string | undefined;
function loadState(): string {
  if (uiState === undefined) {
    try {
      uiState = typeof localStorage !== "undefined" ? localStorage.getItem(STATE_KEY) ?? "" : "";
    } catch {
      uiState = "";
    }
  }
  return uiState;
}

// ---------- the transport ----------

export function createMockTransport(): Transport {
  // One implementation per Backend service (api/services.ts): a missing one fails to compile.
  const impls: MockServices = {
    system: {
      async hello() {
        await latency();
        return { backendVersion: "mock", compatible: true, protocol: 3 };
      },
      // The Backend gives login codes on its unix socket only; the browser never asks.
      async newLoginCode() {
        throw new ConnectError("login codes are only given on the unix socket", Code.PermissionDenied);
      },
    },
    contexts: {
      async listContexts(_req, ctx) {
        await latency(ctx.signal);
        return contextList();
      },
      async *watchContexts(_req, ctx) {
        guard();
        const ch = new Channel<ListContextsResponse>(ctx.signal);
        const l = () => ch.push(contextList());
        ctxListeners.add(l);
        ch.finally(() => ctxListeners.delete(l));
        ch.push(contextList());
        for await (const v of ch) yield v;
      },
      async updateContext(req, ctx) {
        await latency(ctx.signal);
        const c = getCtx(req.context);
        c.ownProtected = req.protected ?? c.ownProtected;
        c.readOnly = req.readOnly ?? c.readOnly;
        c.accent = req.accent ?? c.accent;
        applyProtection();
        notifyContexts();
        return { context: contextInfo(c) };
      },
      async setProtectPattern(req, ctx) {
        await latency(ctx.signal);
        try {
          new RegExp(req.pattern);
        } catch (e) {
          throw new ConnectError(String(e), Code.InvalidArgument);
        }
        protectPattern = req.pattern;
        applyProtection();
        notifyContexts();
        return {};
      },
      async listNamespaces(req, ctx) {
        await latency(ctx.signal);
        const c = getCtx(req.context);
        requireAuth(c);
        return { namespaces: world(c).namespaces() };
      },
    },
    resources: {
      async listKinds(req, ctx) {
        await latency(ctx.signal);
        getCtx(req.context);
        return { kinds: listKinds() };
      },
      async listBuiltinKinds() {
        return { kinds: listBuiltinKinds() };
      },
      async getKind(req, ctx) {
        await latency(ctx.signal);
        getCtx(req.context);
        const def = resolveKind(req.kind);
        const kind = listKinds().find((k) => k.kind === def?.kind && k.group === def.group);
        if (!kind) throw new ConnectError(`kind not found: ${req.kind?.kind ?? ""}`, Code.NotFound);
        return { kind };
      },
      async prefetch() {
        return {};
      },
      async listRelations(req, ctx) {
        await latency(ctx.signal);
        const def = resolveKind(req.kind);
        return { relations: relationInfos(def?.kind ?? req.kind?.kind ?? "") };
      },

      async *watch(req, ctx) {
        guard();
        const c = getCtx(req.context);
        const ch = new Channel<WatchEvent>(ctx.signal);
        if (c.authError) {
          ch.push(statusEv(StreamStatus_Code.AUTH_ERROR, `context "${c.name}": ${c.error}`));
          for await (const v of ch) yield v;
          return;
        }
        warm(c);
        await latency(ctx.signal);
        const w = world(c);
        followReachability(ch, c);
        const sel = req.selector;

        if (sel.case === "kind") {
          const def = resolveKind(sel.value.kind);
          if (!def) {
            ch.push(statusEv(StreamStatus_Code.NOT_FOUND, `the server doesn't have a resource type "${sel.value.kind?.kind ?? ""}"`));
          } else if (c.name === "prod-eu" && def.kind === "Secret") {
            ch.push(statusEv(StreamStatus_Code.FORBIDDEN, `secrets is forbidden: User "dev@corp" cannot list resource "secrets" in API group "" at the cluster scope`));
          } else {
            const scope = new Set(req.namespaces);
            const labelPred = sel.value.labelSelector ? parseLabelSelector(sel.value.labelSelector) : () => true;
            const pred: Pred = (o) => o.kind === def.kind && (!def.namespaced || scope.size === 0 || scope.has(o.ns)) && labelPred(o);
            const members = new Set<string>();
            const snap = [...w.ofKind(def.kind)].filter(pred);
            snap.forEach((o) => members.add(o.uid));
            const unsub = w.subscribe((changes: Change[]) => {
              const a: Obj[] = [], m: Obj[] = [], d: Obj[] = [];
              for (const { type, obj } of changes) {
                if (obj.kind !== def.kind) continue;
                const was = members.has(obj.uid);
                const is = type !== "DELETED" && pred(obj);
                if (is && !was) {
                  members.add(obj.uid);
                  a.push(obj);
                } else if (is && was) m.push(obj);
                else if (!is && was) {
                  members.delete(obj.uid);
                  d.push(obj);
                }
              }
              pushDiff(ch, w, a, m, d);
            });
            ch.finally(unsub);
            pushSnapshot(ch, w, snap);
          }
        } else if (sel.case === "related") {
          const from = findRef(w, sel.value.from);
          const relation = sel.value.relation;
          if (!from) {
            ch.push(statusEv(StreamStatus_Code.NOT_FOUND, `${sel.value.from?.kind?.kind ?? "object"} "${sel.value.from?.name ?? ""}" not found`));
          } else {
            let members = new Map(related(w, from, relation).map((o) => [o.uid, o]));
            const unsub = w.subscribe((changes: Change[]) => {
              if (!w.get(from.uid)) {
                pushDiff(ch, w, [], [], [...members.values()]);
                members = new Map();
                ch.push(statusEv(StreamStatus_Code.NOT_FOUND, `${from.kind.toLowerCase()} "${from.name}" was deleted`));
                unsub();
                return;
              }
              const next = new Map(related(w, from, relation).map((o) => [o.uid, o]));
              const changed = new Set(changes.map((x) => x.obj.uid));
              const a: Obj[] = [], m: Obj[] = [], d: Obj[] = [];
              for (const [uid, o] of next) {
                if (!members.has(uid)) a.push(o);
                else if (changed.has(uid)) m.push(o);
              }
              for (const [uid, o] of members) if (!next.has(uid)) d.push(o);
              members = next;
              pushDiff(ch, w, a, m, d, relationFields(w, from, relation));
            });
            ch.finally(unsub);
            pushSnapshot(ch, w, [...members.values()], relationFields(w, from, relation));
          }
        } else {
          throw new ConnectError("selector is required", Code.InvalidArgument);
        }
        for await (const v of ch) yield v;
      },

      async *watchGraph(req, ctx) {
        guard();
        const c = getCtx(req.root?.context ?? "");
        requireAuth(c);
        warm(c);
        await latency(ctx.signal);
        const w = world(c);
        const root = mustFind(w, req.root);
        const depth = req.depth > 0 ? req.depth : 2;
        const ch = new Channel<Graph>(ctx.signal);
        let sig = "";
        const send = () => {
          if (!w.get(root.uid)) {
            ch.close(new ConnectError(`${root.kind.toLowerCase()} "${root.name}" not found`, Code.NotFound));
            return;
          }
          const g = buildGraph(w, root, depth, req.namespaces);
          const s = g.nodes.map((n) => `${n.summary!.ref!.uid}@${n.summary!.resourceVersion}`).join(",") + "|" + g.edges.map((e) => `${e.fromUid}>${e.toUid}`).join(",");
          if (s === sig) return;
          sig = s;
          ch.push(g);
        };
        let timer: ReturnType<typeof setTimeout> | undefined;
        const unsub = w.subscribe(() => {
          if (!timer) timer = setTimeout(() => ((timer = undefined), send()), 250);
        });
        ch.finally(() => {
          unsub();
          clearTimeout(timer);
        });
        send();
        for await (const v of ch) yield v;
      },

      async *watchProblems(req, ctx) {
        guard();
        const c = getCtx(req.context);
        requireAuth(c);
        warm(c);
        await latency(ctx.signal);
        yield* watchProblems(world(c), req.namespaces, ctx.signal);
      },

      async getObject(req, ctx) {
        await latency(ctx.signal);
        const c = getCtx(req.ref?.context ?? "");
        requireAuth(c);
        const w = world(c);
        const o = mustFind(w, req.ref);
        if (c.name === "prod-eu" && o.kind === "Secret") throw new ConnectError(`secrets "${o.name}" is forbidden: User "dev@corp" cannot get resource "secrets"`, Code.PermissionDenied);
        return { yaml: toYaml(w, o), resourceVersion: o.rv };
      },
      async getSchema(req, ctx) {
        await latency(ctx.signal);
        return { jsonSchema: jsonSchema(req.kind?.kind ?? "") };
      },
      async describe(req, ctx) {
        await latency(ctx.signal);
        const c = getCtx(req.ref?.context ?? "");
        requireAuth(c);
        const w = world(c);
        return { text: describe(w, mustFind(w, req.ref)) };
      },

      async search(req, ctx) {
        await latency(ctx.signal);
        const c = getCtx(req.context);
        requireAuth(c);
        // Like the Backend: only the warm cache is searched, a cold Context yields nothing.
        if (c.state === ConnectionState.UNSPECIFIED) return { summaries: [] };
        const w = world(c);
        return { summaries: searchWorld(w, req.query, req.namespaces, req.limit).map((o) => summarize(w, o)) };
      },
      async checkExec(req, ctx) {
        await latency(ctx.signal);
        const c = getCtx(req.ref?.context ?? "");
        requireAuth(c);
        if (c.readOnly) return { allowed: false, reason: "context is read-only", needsConfirmation: false, containers: [] };
        const needsConfirmation = c.protected;
        const w = world(c);
        const o = findRef(w, req.ref);
        if (!o || o.kind !== "Pod") return { allowed: false, reason: `pod "${req.ref?.name ?? ""}" not found`, needsConfirmation, containers: [] };
        const p = o.pod!;
        const containers = p.containers.filter((x) => !x.init).map((x) => x.name);
        const deny = (reason: string) => ({ allowed: false, reason, needsConfirmation, containers });
        if (o.deleting) return deny(`pod "${o.name}" is terminating`);
        if (p.phase !== "Running") return deny(`pod "${o.name}" is not running (phase ${p.phase})`);
        const container = req.container || containers[0];
        const cs = p.containers.find((x) => !x.init && x.name === container);
        if (!cs) return deny(`container "${container}" is not valid for pod "${o.name}"`);
        if (cs.state !== "running") return deny(`container "${container}" is not running`);
        if (c.name === "prod-eu" && o.ns === "kube-system")
          return deny(`not allowed to exec into pods in namespace "kube-system" (RBAC: create pods/exec): User "dev@corp" cannot create resource "pods/exec"`);
        return { allowed: true, reason: "", needsConfirmation, containers };
      },

      async apply(req, ctx) {
        await latency(ctx.signal);
        const c = getCtx(req.ref?.context ?? "");
        checkMutation(c, req.ref, req.confirmName);
        const w = world(c);
        const o = mustFind(w, req.ref);
        if (req.resourceVersion !== o.rv) {
          return { conflict: true, currentYaml: toYaml(w, o), currentResourceVersion: o.rv };
        }
        let res;
        try {
          res = applyYaml(o, req.yaml);
        } catch (e) {
          if (e instanceof ApplyError) throw new ConnectError(e.message, Code.InvalidArgument);
          throw e;
        }
        if (res.replicas !== undefined) w.scale(o, res.replicas);
        else w.touch(o);
        if (res.imagesChanged && o.kind === "Deployment") w.restart(o);
        return { conflict: false, resourceVersion: o.rv };
      },
      async delete(req, ctx) {
        await latency(ctx.signal);
        const c = getCtx(req.ref?.context ?? "");
        checkMutation(c, req.ref, req.confirmName);
        const w = world(c);
        w.deleteObj(mustFind(w, req.ref));
        return {};
      },
      async scale(req, ctx) {
        await latency(ctx.signal);
        const c = getCtx(req.ref?.context ?? "");
        checkMutation(c, req.ref, req.confirmName);
        const w = world(c);
        const o = mustFind(w, req.ref);
        if (!["Deployment", "ReplicaSet", "StatefulSet"].includes(o.kind)) throw new ConnectError(`${o.kind} "${o.name}" is not scalable`, Code.InvalidArgument);
        if (req.replicas < 0) throw new ConnectError(`spec.replicas: Invalid value: ${req.replicas}: must be greater than or equal to 0`, Code.InvalidArgument);
        w.scale(o, req.replicas);
        return {};
      },
      async restart(req, ctx) {
        await latency(ctx.signal);
        const c = getCtx(req.ref?.context ?? "");
        checkMutation(c, req.ref, req.confirmName);
        const w = world(c);
        const o = mustFind(w, req.ref);
        if (!["Deployment", "StatefulSet", "DaemonSet"].includes(o.kind)) throw new ConnectError(`${o.kind} "${o.name}" cannot be restarted`, Code.InvalidArgument);
        w.restart(o);
        return {};
      },
      async rolloutHistory(req, ctx) {
        await latency(ctx.signal);
        const c = getCtx(req.ref?.context ?? "");
        requireAuth(c);
        const o = mustFind(world(c), req.ref);
        if (!["Deployment", "StatefulSet", "DaemonSet"].includes(o.kind)) throw new ConnectError(`${o.kind} has no rollout history`, Code.InvalidArgument);
        return {
          revisions: world(c)
            .revisions(o)
            .map((r) => ({ revision: BigInt(r.revision), name: r.name, created: timestampFromDate(r.created), images: r.template.containers.map((x) => x.image), current: r.current, replicas: r.replicas })),
        };
      },
      async rollback(req, ctx) {
        await latency(ctx.signal);
        const c = getCtx(req.ref?.context ?? "");
        checkMutation(c, req.ref, req.confirmName);
        const w = world(c);
        const o = mustFind(w, req.ref);
        if (!["Deployment", "StatefulSet", "DaemonSet"].includes(o.kind)) throw new ConnectError(`${o.kind} has no rollout history`, Code.InvalidArgument);
        const revs = w.revisions(o);
        const want = Number(req.revision);
        // 0: the newest one before the current, like `kubectl rollout undo`.
        const to = want ? revs.find((r) => r.revision === want) : revs[revs.findIndex((r) => r.current) + 1];
        if (!to) throw new ConnectError(want ? `revision ${want} not found` : "no previous revision to roll back to", want ? Code.NotFound : Code.FailedPrecondition);
        const same = JSON.stringify(to.template.containers) === JSON.stringify(o.wl!.template.containers);
        if (to.current || same) return { revision: BigInt(to.revision), skipped: true };
        w.rollback(o, to.template);
        return { revision: BigInt(to.revision), skipped: false };
      },
    },
    logs: {
      async *logs(req, ctx) {
        guard();
        const c = getCtx(req.ref?.context ?? "");
        requireAuth(c);
        await latency(ctx.signal);
        const w = world(c);
        // As the Backend: one stream reads from one Context.
        if (req.refs.some((r) => !r.name || (r.context && r.context !== c.name))) {
          throw new ConnectError("every ref needs a name and the same context as `ref`", Code.InvalidArgument);
        }
        const { pods, errors, seed } = logPods([req.ref, ...req.refs], (r) => mustFind(w, r), (o) => related(w, o, "pods"));
        for (const error of errors) yield { lines: [], error };

        const containersOf = (p: (typeof pods)[number]): string[] => {
          const cs = p.pod!.containers;
          if (req.container === "*") return cs.filter((x) => !x.init).map((x) => x.name);
          if (req.container) return cs.some((x) => x.name === req.container) ? [req.container] : [];
          return [cs.find((x) => !x.init)!.name];
        };
        const gens: LogGen[] = [];
        for (const p of pods) {
          const cs = p.pod!.containers;
          if (req.container && req.container !== "*" && !cs.some((x) => x.name === req.container)) {
            if (pods.length === 1) throw new ConnectError(`container ${req.container} is not valid for pod ${p.name}`, Code.InvalidArgument);
            continue;
          }
          const names = containersOf(p);
          for (const n of names) {
            if (req.previous && !(cs.find((x) => x.name === n)!.restarts > 0)) {
              if (pods.length === 1 && names.length === 1) throw new ConnectError(`previous terminated container "${n}" in pod "${p.name}" not found`, Code.InvalidArgument);
              continue;
            }
            gens.push(new LogGen({ pod: p, container: n }));
          }
        }
        const tail = Number(req.tailLines) > 0 ? Number(req.tailLines) : 500;
        // Time range (US-8.2): only lines newer than since_seconds, like PodLogOptions.SinceSeconds.
        const since = Number(req.sinceSeconds) > 0 ? Date.now() - Number(req.sinceSeconds) * 1000 : -Infinity;
        const r = rng(hashString(seed));
        const mk = (g: LogGen, l: { text: string; time: Date }) => ({ pod: g.src.pod.name, container: g.src.container, text: l.text, timestamp: req.timestamps ? nano(l.time, r) : "" });
        type Line = ReturnType<typeof mk> & { t: number };
        const initial: Line[] = [];
        for (const g of gens) for (const l of g.tail(tail, req.previous)) if (l.time.getTime() >= since) initial.push({ ...mk(g, l), t: l.time.getTime() });
        initial.sort((a, b) => a.t - b.t);
        const lines = initial.slice(-tail).map(({ t, ...rest }) => (void t, rest));
        for (let i = 0; i < lines.length; i += 500) yield { lines: lines.slice(i, i + 500) };
        if (!req.follow || req.previous) return;

        // Following, workloads' pod lists stay watched: new pods join, deleted ones are reported (US-8.6).
        const owners = [req.ref, ...req.refs].flatMap((r) => {
          try {
            const o = mustFind(w, r);
            return o.kind === "Pod" ? [] : [o];
          } catch {
            return [];
          }
        });
        const followed = new Set(pods.map((p) => p.uid));
        let active = gens;
        while (!ctx.signal.aborted) {
          await sleep(200 + Math.random() * 700, ctx.signal);
          if (ctx.signal.aborted) return;
          if (isBackendDown()) throw new ConnectError("backend unavailable", Code.Unavailable);
          for (const o of owners) {
            for (const p of related(w, o, "pods")) {
              if (p.deleting || followed.has(p.uid)) continue;
              followed.add(p.uid);
              yield { lines: [], info: `new pod ${p.name}: following it` };
              for (const n of containersOf(p)) active = [...active, new LogGen({ pod: p, container: n })];
            }
          }
          const out: ReturnType<typeof mk>[] = [];
          const gone: LogGen[] = [];
          for (const g of active) {
            if (!w.get(g.src.pod.uid)) gone.push(g);
            else for (const l of g.next()) out.push(mk(g, l));
          }
          const reported = new Set<string>();
          for (const g of gone) {
            active = active.filter((x) => x !== g);
            if (reported.has(g.src.pod.uid)) continue;
            reported.add(g.src.pod.uid);
            if (owners.length) yield { lines: out.splice(0), info: `pod ${g.src.pod.name} deleted` };
            else yield { lines: out.splice(0), error: `pods "${g.src.pod.name}" not found` };
          }
          if (out.length) yield { lines: out };
          if (!active.length && gens.length && !owners.length) return;
        }
      },
    },
    metrics: {
      async *watchMetrics(req, ctx) {
        guard();
        const c = getCtx(req.context);
        requireAuth(c);
        if (!c.metrics) throw new ConnectError(`the server could not find the requested resource (get ${req.nodes ? "nodes" : "pods"}.metrics.k8s.io)`, Code.Unavailable);
        await latency(ctx.signal);
        const w = world(c);
        const scope = new Set(req.namespaces);
        const objs = () =>
          req.nodes ? [...w.ofKind("Node")].filter((n) => n.node!.ready) : [...w.ofKind("Pod")].filter((p) => p.pod!.phase === "Running" && !p.deleting && (scope.size === 0 || scope.has(p.ns)));
        const first = objs();
        const points = first.length > 1500 ? 1 : 60;
        const now = Date.now();
        const backfill: MetricSample[] = [];
        for (let i = points - 1; i >= 0; i--) {
          const t = new Date(now - i * 15_000);
          for (const o of first) backfill.push(sample(w, o, t));
        }
        for (let i = 0; i < backfill.length; i += 5000) yield { samples: backfill.slice(i, i + 5000) };
        while (!ctx.signal.aborted) {
          await sleep(3000, ctx.signal);
          if (ctx.signal.aborted) return;
          if (isBackendDown()) throw new ConnectError("backend unavailable", Code.Unavailable);
          const t = new Date();
          yield { samples: objs().map((o) => sample(w, o, t)) };
        }
      },
    },
    portForwards: portForwardService({
        ctx: getCtx,
        world: (name) => world(getCtx(name)),
        findRef,
        checkMutation: (context, ref, confirmName) => checkMutation(getCtx(context), ref, confirmName),
      }),
    nodes: nodeService({
        world: (name) => world(getCtx(name)),
        checkMutation: (context, ref, confirmName) => checkMutation(getCtx(context), ref, confirmName),
      }),
    cronJobs: cronJobService({
        world: (name) => world(getCtx(name)),
        checkMutation: (context, ref, confirmName) => checkMutation(getCtx(context), ref, confirmName),
      }),
    debug: debugService({
        world: (name) => world(getCtx(name)),
        checkMutation: (context, ref, confirmName) => checkMutation(getCtx(context), ref, confirmName),
      }),
    urls: urlService({ world: (name) => world(getCtx(name)) }),
    diagnostics: diagnosticsService(),
    commands: commandService({
        world: (name) => world(getCtx(name)),
        findRef,
        checkMutation: (context, ref, confirmName) => checkMutation(getCtx(context), ref, confirmName),
      }),
    state: {
      async getState(_req, ctx) {
        await latency(ctx.signal);
        return { uiStateJson: loadState() };
      },
      async saveState(req, ctx) {
        await latency(ctx.signal);
        uiState = req.uiStateJson;
        try {
          if (typeof localStorage !== "undefined") localStorage.setItem(STATE_KEY, uiState);
        } catch {
          /* ignore quota / privacy mode */
        }
        return {};
      },
      async getLayouts(_req, ctx) {
        await latency(ctx.signal);
        return layoutsResponse();
      },
      async *watchLayouts(_req, ctx) {
        guard();
        const ch = new Channel<GetLayoutsResponse>(ctx.signal);
        ch.finally(onLayoutsChanged((r) => ch.push(r)));
        yield layoutsResponse();
        yield* ch;
      },
      async saveLayoutPreset(req, ctx) {
        await latency(ctx.signal);
        guard();
        return { layout: saveLayoutPreset(req.kind, req.preset, req.create) };
      },
      async deleteLayoutPreset(req, ctx) {
        await latency(ctx.signal);
        guard();
        return { layout: deleteLayoutPreset(req.kind, req.name) };
      },
    },
  };
  return createRouterTransport(({ service }) => {
    for (const name of Object.keys(SERVICES) as ServiceName[]) service(SERVICES[name], impls[name] as unknown as Parameters<typeof service>[1]);
  });
}

// ---------- control surface (devtools: window.__ketuiMock) ----------

export const mockControl = {
  /** Simulate the Backend process going away: all RPCs fail with Unavailable, open streams end. */
  setBackendDown(down: boolean): void {
    setBackendDown(down);
  },
  isBackendDown,
  /** Simulate a cluster becoming unreachable: Watch streams get STATUS RECONNECTING, the Context goes DEGRADED. */
  setClusterUnreachable(context: string, unreachable: boolean): void {
    const c = getCtx(context);
    c.unreachable = unreachable;
    if (c.state !== ConnectionState.UNSPECIFIED && !c.authError) {
      c.state = unreachable ? ConnectionState.DEGRADED : ConnectionState.READY;
      c.error = unreachable ? `Get "https://${c.cluster}/api": dial tcp: i/o timeout` : "";
    }
    notifyContexts();
  },
  /** Add a Context at runtime (simulates a kubeconfig change). */
  addContext(name: string): void {
    if (CONTEXTS.some((c) => c.name === name)) return;
    CONTEXTS.push({ name, cluster: `kind-${name}`, user: name, defaultNamespace: "default", current: false, protected: /prod/.test(name), readOnly: false, state: ConnectionState.UNSPECIFIED, error: "", metrics: false, authError: false, unreachable: false });
    notifyContexts();
  },
  removeContext(name: string): void {
    const i = CONTEXTS.findIndex((c) => c.name === name);
    if (i >= 0) CONTEXTS.splice(i, 1);
    notifyContexts();
  },
};

if (typeof window !== "undefined") {
  (window as unknown as { __ketuiMock?: typeof mockControl }).__ketuiMock = mockControl;
}
