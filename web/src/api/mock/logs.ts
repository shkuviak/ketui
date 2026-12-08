// Deterministic, realistic fake container logs.
import { Code, ConnectError } from "@connectrpc/connect";
import type { ResourceRef } from "../../gen/ketui/v1/types_pb";
import { isWorkload } from "./kinds";
import { hashString, rng } from "./util";
import type { Obj } from "./world";

const C = { reset: "\x1b[0m", dim: "\x1b[2m", red: "\x1b[31m", green: "\x1b[32m", yellow: "\x1b[33m", blue: "\x1b[34m", cyan: "\x1b[36m", bold: "\x1b[1m" };
const PATHS = ["/v1/payments", "/v1/payments/{id}", "/v1/refunds", "/healthz", "/metrics", "/v1/cart/items", "/v1/checkout/session", "/api/search"];
const METHODS = ["GET", "GET", "GET", "POST", "PUT", "DELETE"];

type Style = "json" | "ansi" | "plain" | "postgres" | "nginx";

function styleFor(image: string, container: string): Style {
  if (/postgres/.test(image)) return "postgres";
  if (/nginx|envoy|hello|echo/.test(image) || container === "envoy") return "nginx";
  if (/api|web|cart|search/.test(image)) return "json";
  if (/worker|reconcile|cron|indexer|ledger/.test(image)) return "ansi";
  return "plain";
}

function level(r: () => number): "INFO" | "WARN" | "ERROR" | "DEBUG" {
  const x = r();
  return x < 0.04 ? "ERROR" : x < 0.12 ? "WARN" : x < 0.2 ? "DEBUG" : "INFO";
}

function line(style: Style, r: () => number, when: Date, pod: string): string {
  const lvl = level(r);
  const ms = 1 + Math.floor(r() * (lvl === "ERROR" ? 3000 : 120));
  const path = PATHS[Math.floor(r() * PATHS.length)].replace("{id}", `pay_${Math.floor(r() * 1e8).toString(36)}`);
  const method = METHODS[Math.floor(r() * METHODS.length)];
  const status = lvl === "ERROR" ? 500 + Math.floor(r() * 4) : lvl === "WARN" ? 429 : r() < 0.1 ? 404 : 200;
  const reqId = Math.floor(r() * 2 ** 32).toString(16).padStart(8, "0");
  switch (style) {
    case "json":
      return JSON.stringify({ level: lvl.toLowerCase(), ts: when.toISOString(), caller: "http/server.go:142", msg: lvl === "ERROR" ? "upstream request failed" : "request completed", method, path, status, duration_ms: ms, request_id: reqId, ...(lvl === "ERROR" ? { error: "dial tcp 10.96.12.7:5432: connect: connection refused" } : {}) });
    case "ansi": {
      const color = lvl === "ERROR" ? C.red : lvl === "WARN" ? C.yellow : lvl === "DEBUG" ? C.blue : C.green;
      const msgs = {
        INFO: [`processed job ${C.bold}job_${reqId}${C.reset} in ${ms}ms`, `batch committed rows=${Math.floor(r() * 500)}`, `heartbeat ok queue_depth=${Math.floor(r() * 40)}`],
        DEBUG: [`polling queue payments-jobs (lag=${Math.floor(r() * 9)}s)`, `cache hit ratio=${(0.8 + r() * 0.2).toFixed(3)}`],
        WARN: [`retrying job job_${reqId} attempt=${1 + Math.floor(r() * 3)} backoff=${ms}ms`, `slow query took ${ms * 10}ms`],
        ERROR: [`job job_${reqId} failed: context deadline exceeded`, `lost connection to broker: EOF`],
      }[lvl];
      return `${C.dim}${when.toISOString().slice(11, 23)}${C.reset} ${color}${lvl.padEnd(5)}${C.reset} ${C.cyan}[${pod.split("-")[0]}]${C.reset} ${msgs[Math.floor(r() * msgs.length)]}`;
    }
    case "postgres": {
      const t = when.toISOString().replace("T", " ").slice(0, 23) + " UTC";
      if (lvl === "ERROR") return `${t} [${100 + Math.floor(r() * 900)}] ERROR:  duplicate key value violates unique constraint "payments_pkey"`;
      if (lvl === "WARN") return `${t} [${100 + Math.floor(r() * 900)}] LOG:  checkpoint complete: wrote ${Math.floor(r() * 900)} buffers (${(r() * 5).toFixed(1)}%)`;
      return `${t} [${100 + Math.floor(r() * 900)}] LOG:  duration: ${(ms / 10).toFixed(3)} ms  statement: SELECT * FROM ledger_entries WHERE account_id = $1`;
    }
    case "nginx": {
      const ip = `10.42.${Math.floor(r() * 4)}.${Math.floor(r() * 250)}`;
      return `${ip} - - [${when.toUTCString()}] "${method} ${path} HTTP/1.1" ${status} ${Math.floor(r() * 9000)} "-" "kube-probe/1.31" rt=${(ms / 1000).toFixed(3)}`;
    }
    default:
      return `${when.toISOString()} ${lvl} ${["reconciling", "watching resources", "leader election renewed", "sync complete", "updated status"][Math.floor(r() * 5)]} ${lvl === "ERROR" ? "err=\"the object has been modified\"" : ""}`.trimEnd();
  }
}

const PANIC = (svc: string) => [
  `${C.red}panic: runtime error: invalid memory address or nil pointer dereference${C.reset}`,
  "[signal SIGSEGV: segmentation violation code=0x1 addr=0x18 pc=0x9a3f2c]",
  "",
  "goroutine 1 [running]:",
  `github.com/acme/${svc}/internal/queue.(*Consumer).Start(0x0, {0x1c4e2a8, 0xc0000b6000})`,
  `\t/src/internal/queue/consumer.go:87 +0x4c`,
  `main.run({0x1c4e2a8, 0xc0000b6000})`,
  `\t/src/cmd/${svc}/main.go:64 +0x2f1`,
  "main.main()",
  `\t/src/cmd/${svc}/main.go:31 +0x25`,
];
const OOM = ["ts=2026-12-08T10:21:44.012Z caller=head.go:615 level=info component=tsdb msg=\"Replaying WAL, this may take a while\"", "ts=2026-12-08T10:21:51.887Z caller=head.go:686 level=info component=tsdb msg=\"WAL segment loaded\" segment=1873 maxSegment=2210", "fatal error: runtime: out of memory", "", "runtime stack:", "runtime.throw({0x2c1d6f1?, 0x0?})", "\t/usr/local/go/src/runtime/panic.go:1023 +0x5c"];

export interface LogSource {
  pod: Obj;
  container: string;
}

/** Stateful per-(pod, container) generator. */
export class LogGen {
  readonly src: LogSource;
  private r: () => number;
  private style: Style;
  private failure: string | undefined;
  constructor(src: LogSource) {
    this.src = src;
    this.r = rng(hashString(src.pod.uid + src.container));
    const c = src.pod.pod!.containers.find((x) => x.name === src.container);
    this.style = styleFor(c?.image ?? "", src.container);
    this.failure = c && !c.ready && !c.init ? src.pod.pod!.failure : undefined;
  }

  /** The last `n` lines up to now (or of the previous instance). */
  tail(n: number, previous: boolean): { text: string; time: Date }[] {
    const out: { text: string; time: Date }[] = [];
    const end = previous ? Date.now() - 45_000 : Date.now();
    const c = this.src.pod.pod!.containers.find((x) => x.name === this.src.container);
    if (c?.init) {
      const lines = ["running migrations…", "applied 41 migrations in 2.31s", "schema up to date"];
      return lines.map((text, i) => ({ text, time: new Date(this.src.pod.created.getTime() + 2000 + i * 900) }));
    }
    if (this.src.pod.pod!.phase === "Pending" && !previous) return [];
    const crash = previous || this.failure === "crash" || this.failure === "oom";
    const tailLines = crash ? (this.failure === "oom" || (previous && this.src.pod.pod!.failure === "oom") ? OOM : PANIC(this.src.pod.name.split("-")[0])) : [];
    const count = crash ? Math.min(n, 40) : n;
    const step = crash ? 400 : 1300;
    const start = end - (count + tailLines.length) * step;
    const startMs = Math.max(start, this.src.pod.created.getTime());
    for (let i = 0; i < count - tailLines.length && out.length < n; i++) {
      const t = new Date(startMs + i * step + this.r() * step);
      out.push({ text: line(this.style, this.r, t, this.src.pod.name), time: t });
    }
    if (crash) {
      const base = out.length ? out[out.length - 1].time.getTime() : end;
      tailLines.forEach((text, i) => out.push({ text, time: new Date(base + 50 + i) }));
    }
    return out.slice(-n);
  }

  /** New live lines (0–3). Crashing containers produce nothing new. */
  next(): { text: string; time: Date }[] {
    if (this.failure || this.src.pod.pod!.phase !== "Running" || this.src.pod.deleting) return [];
    const n = Math.floor(this.r() * 4);
    const out = [];
    for (let i = 0; i < n; i++) {
      const t = new Date();
      out.push({ text: line(this.style, this.r, t, this.src.pod.name), time: t });
    }
    return out;
  }
}

/** RFC3339Nano from a Date. */
export function nano(d: Date, r: () => number = Math.random): string {
  return d.toISOString().replace(/Z$/, `${String(Math.floor(r() * 1e6)).padStart(6, "0")}Z`);
}

/**
 * Resolves a LogsRequest's `ref` + `refs` into de-duplicated pods (workloads and
 * services expand to their pods), like the Backend. With one ref its error is
 * thrown as is; with several, a failing ref becomes a source error and the rest
 * still stream.
 */
export function logPods(
  refs: (ResourceRef | undefined)[],
  find: (r: ResourceRef | undefined) => Obj,
  podsOf: (o: Obj) => Obj[],
): { pods: Obj[]; errors: string[]; seed: string } {
  const seen = new Set<string>();
  const pods: Obj[] = [];
  const errors: string[] = [];
  let seed = "";
  for (const r of refs) {
    let got: Obj[];
    try {
      const o = find(r);
      seed ||= o.uid;
      if (o.kind === "Pod") got = [o];
      else if (isWorkload(o.kind) || o.kind === "Service") got = podsOf(o).filter((p) => !p.deleting);
      else throw new ConnectError(`cannot get logs for ${o.kind}`, Code.InvalidArgument);
    } catch (e) {
      if (refs.length === 1) throw e;
      errors.push(`${r?.kind?.kind ?? "resource"}/${r?.name ?? ""}: ${e instanceof ConnectError ? e.rawMessage : String(e)}`);
      continue;
    }
    for (const p of got) {
      if (seen.has(p.uid)) continue;
      seen.add(p.uid);
      pods.push(p);
    }
  }
  if (!pods.length && errors.length) throw new ConnectError(errors.join("; "), Code.NotFound);
  return { pods, errors, seed };
}
