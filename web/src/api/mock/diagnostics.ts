// Mock DiagnosticsService: a few made-up tasks and log lines, then whatever the tests add.
import { create } from "@bufbuild/protobuf";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import type { ServiceImpl } from "@connectrpc/connect";
import {
  LogEntry_Level,
  LogEntrySchema,
  Task_Kind,
  Task_State,
  TaskSchema,
  WatchLogsResponseSchema,
  WatchTasksResponseSchema,
  type DiagnosticsService,
  type LogEntry,
  type Task,
  type WatchLogsResponse,
  type WatchTasksResponse,
} from "../../gen/ketui/v1/diagnostics_pb";
import { Channel, guard } from "./util";

let running: Task[] = [];
let finished: Task[] = [];
let logs: LogEntry[] = [];
let lastId = 0n;
let lastSeq = 0n;
let seeded = false;
const taskListeners = new Set<() => void>();
const logListeners = new Set<(e: LogEntry) => void>();
const notifyTasks = () => taskListeners.forEach((l) => l());

/** Mock-only: starts a task, `agoMs` ago. Call the result to end it, with an error if it failed. */
export function beginMockTask(context: string, title: string, o: { kind?: Task_Kind; detail?: string; agoMs?: number } = {}): (error?: string) => void {
  const started = timestampFromDate(new Date(Date.now() - (o.agoMs ?? 0)));
  const task = create(TaskSchema, { id: ++lastId, kind: o.kind ?? Task_Kind.LOAD, context, title, detail: o.detail ?? "", state: Task_State.RUNNING, started });
  running = [...running, task];
  notifyTasks();
  return (error = "") => {
    if (!running.includes(task)) return;
    running = running.filter((t) => t !== task);
    const ended = timestampFromDate(new Date());
    const over: Task = { ...task, state: error ? Task_State.FAILED : Task_State.DONE, error, ended };
    finished = [over, ...finished];
    notifyTasks();
  };
}

/** Mock-only: logs a line. */
export function addMockLog(level: LogEntry_Level, message: string, attrs: Record<string, string> = {}): void {
  const e = create(LogEntrySchema, {
    seq: ++lastSeq,
    time: timestampFromDate(new Date()),
    level,
    message,
    attrs: Object.entries(attrs).map(([key, value]) => ({ key, value })),
  });
  logs = [...logs, e];
  logListeners.forEach((l) => l(e));
}

/** Mock-only: no task, no log, and no made-up ones either (tests). */
export function resetDiagnostics(): void {
  seeded = true;
  running = [];
  finished = [];
  logs = [];
  notifyTasks();
}

/** Something to look at with VITE_MOCK=1: a Context that opens, one API group being slow. */
function seed() {
  if (seeded) return;
  seeded = true;
  addMockLog(LogEntry_Level.INFO, "ketui backend listening", { url: "http://127.0.0.1:7787/", version: "mock" });
  const during = (ms: number, end: (error?: string) => void, error?: string) => setTimeout(() => end(error), ms);
  during(1500, beginMockTask("staging", "Fetch pods"));
  during(2500, beginMockTask("staging", "Fetch events"));
  during(9000, beginMockTask("staging", "GET /apis/metrics.k8s.io/v1beta1", { kind: Task_Kind.REQUEST, detail: "user" }), "503 Service Unavailable");
  const endDiscovery = beginMockTask("staging", "Fetch the kinds (CRDs included)", { kind: Task_Kind.DISCOVERY });
  setTimeout(() => {
    endDiscovery();
    addMockLog(LogEntry_Level.INFO, "kinds discovered", { context: "staging", kinds: "84", took: "9.02s" });
    addMockLog(LogEntry_Level.WARN, "API group not available", { context: "staging", group: "metrics.k8s.io/v1beta1" });
  }, 9000);
}

export function diagnosticsService(): ServiceImpl<typeof DiagnosticsService> {
  return {
    async *watchTasks(_req, ctx) {
      guard();
      seed();
      const ch = new Channel<WatchTasksResponse>(ctx.signal);
      const send = () => ch.push(create(WatchTasksResponseSchema, { running, finished }));
      taskListeners.add(send);
      ch.finally(() => taskListeners.delete(send));
      send();
      for await (const v of ch) yield v;
    },

    async *watchLogs(_req, ctx) {
      guard();
      seed();
      const ch = new Channel<WatchLogsResponse>(ctx.signal);
      const send = (entries: LogEntry[]) => ch.push(create(WatchLogsResponseSchema, { entries }));
      const one = (e: LogEntry) => send([e]);
      logListeners.add(one);
      ch.finally(() => logListeners.delete(one));
      send(logs);
      for await (const v of ch) yield v;
    },
  };
}
