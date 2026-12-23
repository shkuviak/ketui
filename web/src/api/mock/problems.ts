// Mock of ResourceService.WatchProblems: the Backend's Problem rules (technical-specs §6.6) over the
// fake cluster. The mock world has fewer timestamps than real objects, so "since" times are
// remembered per stream state where the Backend reads them from conditions.
import { create } from "@bufbuild/protobuf";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import { WatchProblemsResponseSchema, type WatchProblemsResponse } from "../../gen/ketui/v1/services_pb";
import { Health, ProblemSchema, SummarySchema, type Problem, type Summary } from "../../gen/ketui/v1/types_pb";
import { isNamespaced, kindRef } from "./kinds";
import { summarize } from "./summary";
import { Channel } from "./util";
import { isPodReady, type Obj, type World } from "./world";

const MIN = 60_000;
export const PROBLEM_RULES = {
  debounceMs: 500,
  tickMs: 15_000,
  podPending: 5 * MIN,
  podNotReady: 2 * MIN,
  podRestartWindow: 15 * MIN,
  workloadDegraded: 5 * MIN,
  progressDeadline: 10 * MIN,
  pvcPending: 2 * MIN,
  eventWindow: 60 * MIN,
};

const ERROR_WAITING = new Set(["CrashLoopBackOff", "ImagePullBackOff", "ErrImagePull", "ErrImageNeverPull", "InvalidImageName", "CreateContainerConfigError", "CreateContainerError", "RunContainerError"]);
const GENERIC_EVENT_REASONS = new Set(["BackOff"]);

interface Finding {
  severity: Health;
  reason: string;
  message: string;
  since: Date;
  /** Synthetic, generic or empty message: a Warning event's message replaces it. */
  weak?: boolean;
}

/** Per-World memory of when things started (the mock has no condition timestamps). */
export interface ProblemMemory {
  restarts: Map<string, { total: number; at?: Date }>;
  notReady: Map<string, Date>;
  degraded: Map<string, Date>;
}

const memories = new WeakMap<World, ProblemMemory>();
export function memoryOf(w: World): ProblemMemory {
  let m = memories.get(w);
  if (!m) memories.set(w, (m = { restarts: new Map(), notReady: new Map(), degraded: new Map() }));
  return m;
}

function latestEvent(w: World, o: Obj): Date | undefined {
  let t: Date | undefined;
  for (const e of w.eventsOf(o.uid)) if (e.ev!.type === "Warning" && (!t || e.ev!.lastSeen > t)) t = e.ev!.lastSeen;
  return t;
}

function podFinding(w: World, o: Obj, mem: ProblemMemory, now: Date): Finding | undefined {
  const p = o.pod!;
  if (o.deleting || p.phase === "Succeeded") {
    mem.notReady.delete(o.uid);
    return undefined;
  }
  const main = p.containers.filter((c) => !c.init);
  const multi = p.containers.length > 1;
  const label = (name: string, msg: string) => (multi && msg ? `${name}: ${msg}` : msg);
  const total = main.reduce((n, c) => n + c.restarts, 0);
  const prev = mem.restarts.get(o.uid);
  // Restarts the simulation adds in quiet namespaces are only there to animate big tables.
  const quiet = w.quietNamespaces.has(o.ns);
  const restartAt = prev && total > prev.total && !quiet ? now : prev?.at;
  mem.restarts.set(o.uid, { total, at: restartAt });
  const lastEvent = latestEvent(w, o);
  const recent = restartAt ?? lastEvent ?? p.started ?? o.created;

  if (p.phase === "Failed") {
    return { severity: Health.ERROR, reason: "Failed", message: label(main[0]?.name ?? "", "terminated with exit code 1 (Error)"), since: p.started ?? o.created };
  }
  for (const c of p.containers) {
    const [state, reason = ""] = c.state.split(":");
    if (state === "waiting" && ERROR_WAITING.has(reason)) {
      const msg = reason === "CrashLoopBackOff" ? `restarted ${c.restarts}×, last exit code 1 (Error)` : reason === "ImagePullBackOff" ? `Back-off pulling image "${c.image}"` : "";
      return { severity: Health.ERROR, reason, message: label(c.name, msg), since: recent, weak: !msg || reason === "ImagePullBackOff" || reason === "ErrImagePull" };
    }
    if (state === "terminated" && reason === "OOMKilled") {
      const lim = p.limits.mem ? ` (limit ${Math.round(p.limits.mem / 2 ** 20)}Mi)` : "";
      return { severity: Health.ERROR, reason: "OOMKilled", message: label(c.name, `out of memory${lim}, restarted ${c.restarts}×`), since: recent };
    }
  }
  const age = now.getTime() - o.created.getTime();
  if (p.phase === "Pending" && age > PROBLEM_RULES.podPending) {
    if (!p.node) {
      const n = w.countKind("Node");
      return { severity: Health.WARNING, reason: "Unschedulable", message: `0/${n} nodes are available: ${n} Insufficient memory.`, since: o.created };
    }
    const waiting = main.find((c) => c.state.startsWith("waiting:"));
    return { severity: Health.WARNING, reason: "Pending", message: waiting ? label(waiting.name, `waiting: ${waiting.state.slice(8)}`) : "", since: o.created, weak: true };
  }
  if (restartAt && now.getTime() - restartAt.getTime() <= PROBLEM_RULES.podRestartWindow) {
    const c = main.find((x) => x.restarts > 0) ?? main[0];
    return { severity: Health.WARNING, reason: "Restarting", message: label(c.name, `restarted ${c.restarts}×, last exit code 137 (Error)`), since: restartAt };
  }
  if (p.phase === "Running" && !isPodReady(o)) {
    const since = mem.notReady.get(o.uid) ?? now;
    mem.notReady.set(o.uid, since);
    if (now.getTime() - since.getTime() > PROBLEM_RULES.podNotReady) {
      const names = main.filter((c) => !c.ready).map((c) => c.name);
      return { severity: Health.WARNING, reason: "NotReady", message: `containers with unready status: [${names.join(" ")}]`, since, weak: true };
    }
    return undefined;
  }
  mem.notReady.delete(o.uid);
  return undefined;
}

function workloadFinding(w: World, o: Obj, mem: ProblemMemory, now: Date): Finding | undefined {
  const st = w.workloadStatus(o);
  if (st.desired <= 0 || st.ready >= st.desired) {
    mem.degraded.delete(o.uid);
    return undefined;
  }
  let since = mem.degraded.get(o.uid);
  if (!since) {
    // Best guess on first sight: when the oldest not-ready pod appeared.
    const pods = (o.kind === "Deployment" ? w.ownedBy(o.uid).flatMap((rs) => w.ownedBy(rs.uid)) : w.ownedBy(o.uid)).filter((p) => p.kind === "Pod" && !isPodReady(p));
    since = pods.reduce<Date>((a, p) => (p.created < a ? p.created : a), now);
    mem.degraded.set(o.uid, since);
  }
  const msg = `${st.ready}/${st.desired} replicas ready`;
  if (st.ready === 0) return { severity: Health.ERROR, reason: "Unavailable", message: msg, since, weak: true };
  if (o.kind === "Deployment" && st.rolling) {
    const rses = w.ownedBy(o.uid).filter((x) => x.kind === "ReplicaSet");
    const newest = rses.reduce<Obj | undefined>((a, b) => (!a || (b.wl?.revision ?? 0) > (a.wl?.revision ?? 0) ? b : a), undefined);
    if (newest && now.getTime() - newest.created.getTime() > PROBLEM_RULES.progressDeadline) {
      return {
        severity: Health.WARNING,
        reason: "ProgressDeadlineExceeded",
        message: `ReplicaSet "${newest.name}" has timed out progressing.`,
        since: new Date(newest.created.getTime() + PROBLEM_RULES.progressDeadline),
      };
    }
  }
  if (now.getTime() - since.getTime() <= PROBLEM_RULES.workloadDegraded) return undefined;
  return { severity: Health.WARNING, reason: "Degraded", message: msg, since, weak: true };
}

/** The Problem of an object by the Backend's rules (contract cases: testdata/contract/objects.json). */
export function finding(w: World, o: Obj, mem: ProblemMemory, now: Date): Finding | undefined {
  switch (o.kind) {
    case "Pod":
      return podFinding(w, o, mem, now);
    case "Deployment":
    case "StatefulSet":
    case "DaemonSet":
      return workloadFinding(w, o, mem, now);
    case "Job": {
      const st = w.workloadStatus(o);
      if (st.succeeded < st.desired && st.failed > 0 && st.active === 0) {
        return { severity: Health.ERROR, reason: "BackoffLimitExceeded", message: "Job has reached the specified backoff limit", since: o.job?.end ?? o.job?.start ?? o.created };
      }
      return undefined;
    }
    case "PersistentVolumeClaim": {
      const c = o.pvc!;
      if (c.phase === "Lost") return { severity: Health.ERROR, reason: "Lost", message: c.volume ? `volume ${c.volume} is gone` : "the bound volume is gone", since: o.created, weak: true };
      if (c.phase === "Pending" && now.getTime() - o.created.getTime() > PROBLEM_RULES.pvcPending) return { severity: Health.WARNING, reason: "Pending", message: "not bound to a volume", since: o.created, weak: true };
      return undefined;
    }
    case "Node": {
      const n = o.node!;
      if (!n.ready) return { severity: Health.ERROR, reason: "NotReady", message: "Kubelet stopped posting node status.", since: latestEvent(w, o) ?? o.created };
      if (n.pressure) return { severity: Health.WARNING, reason: n.pressure, message: `kubelet has ${n.pressure.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase()}`, since: latestEvent(w, o) ?? o.created };
      if (n.unschedulable) return { severity: Health.WARNING, reason: "Unschedulable", message: "node is cordoned", since: o.created, weak: true };
      return undefined;
    }
  }
  return undefined;
}

const RULE_KINDS = ["Pod", "Deployment", "StatefulSet", "DaemonSet", "Job", "PersistentVolumeClaim", "Node"];

interface Row {
  p: Problem;
  weak: boolean;
  evCount: number;
}

function severityRank(h: Health): number {
  return h === Health.ERROR ? 2 : h === Health.WARNING ? 1 : 0;
}

/** Every Problem in the scope, ranked like the Backend. */
export function computeProblems(w: World, namespaces: string[], now = new Date(), mem = memoryOf(w)): Problem[] {
  const scope = new Set(namespaces.filter(Boolean));
  const inScope = (ns: string) => scope.size === 0 || ns === "" || scope.has(ns);
  const rows: Row[] = [];
  const byUid = new Map<string, Row>();
  const summaries = new Map<string, Summary>();
  const sum = (o: Obj) => {
    let s = summaries.get(o.uid);
    if (!s) summaries.set(o.uid, (s = summarize(w, o)));
    return s;
  };

  for (const kind of RULE_KINDS) {
    for (const o of w.ofKind(kind)) {
      if (isNamespaced(kind) && !inScope(o.ns)) continue;
      const f = finding(w, o, mem, now);
      if (!f) continue;
      const row: Row = {
        p: create(ProblemSchema, { summary: sum(o), severity: f.severity, reason: f.reason, message: f.message, since: timestampFromDate(f.since), count: 1 }),
        weak: !!f.weak,
        evCount: 0,
      };
      rows.push(row);
      byUid.set(o.uid, row);
    }
  }

  // Warning events of the last hour, grouped per involved object and reason.
  interface Group { uid: string; kind: string; ns: string; name: string; reason: string; message: string; last: Date; count: number }
  const groups = new Map<string, Group>();
  for (const e of w.ofKind("Event")) {
    const ev = e.ev!;
    if (ev.type !== "Warning") continue;
    if (!inScope(e.ns) && ev.involvedNs !== "") continue;
    if (now.getTime() - ev.lastSeen.getTime() > PROBLEM_RULES.eventWindow) continue;
    const key = `${ev.involvedUid}|${ev.reason}`;
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { uid: ev.involvedUid, kind: ev.involvedKind, ns: ev.involvedNs, name: ev.involvedName, reason: ev.reason, message: "", last: new Date(0), count: 0 }));
    g.count += Math.max(ev.count, 1);
    if (ev.lastSeen >= g.last) {
      g.last = ev.lastSeen;
      g.message = ev.message;
    }
  }
  const glist = [...groups.values()].sort((a, b) => a.last.getTime() - b.last.getTime() || a.reason.localeCompare(b.reason));
  for (const g of glist) {
    const row = byUid.get(g.uid);
    if (row) {
      // The resource row wins; the events add their count and maybe a better message.
      row.evCount += g.count;
      if (g.message && !GENERIC_EVENT_REASONS.has(g.reason) && row.weak) {
        row.p.message = g.message;
        row.weak = false;
      }
      continue;
    }
    const involved = w.get(g.uid);
    const summary = involved
      ? sum(involved)
      : create(SummarySchema, { ref: { context: w.context, kind: kindRef(g.kind), namespace: g.ns, name: g.name, uid: g.uid } });
    rows.push({
      p: create(ProblemSchema, { summary, severity: Health.WARNING, reason: g.reason, message: g.message, since: timestampFromDate(g.last), count: g.count }),
      weak: false,
      evCount: 0,
    });
  }

  const out = rows.map((r) => {
    if (r.evCount > 1) r.p.count = r.evCount;
    return r.p;
  });
  const ms = (p: Problem) => (p.since ? Number(p.since.seconds) * 1000 + Math.floor(p.since.nanos / 1e6) : 0);
  out.sort((a, b) => {
    const ra = a.summary?.ref, rb = b.summary?.ref;
    return (
      severityRank(b.severity) - severityRank(a.severity) ||
      ms(b) - ms(a) ||
      (ra?.kind?.kind ?? "").localeCompare(rb?.kind?.kind ?? "") ||
      (ra?.namespace ?? "").localeCompare(rb?.namespace ?? "") ||
      (ra?.name ?? "").localeCompare(rb?.name ?? "") ||
      a.reason.localeCompare(b.reason)
    );
  });
  return out;
}

function signature(ps: Problem[]): string {
  return ps
    .map((p) => `${p.summary?.ref?.uid}|${p.summary?.ref?.name}|${p.summary?.resourceVersion}|${p.severity}|${p.reason}|${p.message}|${p.since?.seconds}|${p.count}`)
    .join("\n");
}

/** The stream: the full list at once, then again (debounced) only when it changed. */
export async function* watchProblems(w: World, namespaces: string[], signal: AbortSignal): AsyncGenerator<WatchProblemsResponse> {
  const ch = new Channel<WatchProblemsResponse>(signal);
  let sig: string | null = null;
  const send = () => {
    const ps = computeProblems(w, namespaces);
    const s = signature(ps);
    if (s === sig) return;
    sig = s;
    ch.push(create(WatchProblemsResponseSchema, { problems: ps }));
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const unsub = w.subscribe(() => {
    if (!timer) timer = setTimeout(() => ((timer = undefined), send()), PROBLEM_RULES.debounceMs);
  });
  const tick = setInterval(send, PROBLEM_RULES.tickMs);
  ch.finally(() => {
    unsub();
    clearTimeout(timer);
    clearInterval(tick);
  });
  send();
  yield* ch;
}
