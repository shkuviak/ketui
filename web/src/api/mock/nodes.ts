// Mock NodeService (technical-specs §7.3): cordon flips `unschedulable` (the scheduler of the
// mock world already skips such Nodes); drain cordons, then evicts the Node's pods one by one,
// like `kubectl drain --ignore-daemonsets`, so their controllers recreate them elsewhere.
import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { Code, ConnectError, type ServiceImpl } from "@connectrpc/connect";
import { CommandExitSchema, CommandOutputSchema, CommandStartedSchema, RunCommandEventSchema } from "../../gen/ketui/v1/commands_pb";
import type { NodeService } from "../../gen/ketui/v1/nodes_pb";
import type { ResourceRef } from "../../gen/ketui/v1/types_pb";
import { guard, latency, sleep } from "./util";
import type { Obj, World } from "./world";

export interface NodeDeps {
  world(context: string): World;
  checkMutation(context: string, ref: ResourceRef | undefined, confirmName: string): void;
}

function findNode(deps: NodeDeps, ref: ResourceRef | undefined): { w: World; node: Obj } {
  if (!ref?.context || !ref.name) throw new ConnectError("ref with context and name is required", Code.InvalidArgument);
  if (ref.kind?.group || ref.kind?.kind !== "Node") throw new ConnectError("only Nodes can be cordoned or drained", Code.InvalidArgument);
  const w = deps.world(ref.context);
  const node = w.find("Node", "", ref.name);
  if (!node?.node) throw new ConnectError(`nodes "${ref.name}" not found`, Code.NotFound);
  return { w, node };
}

function setUnschedulable(w: World, node: Obj, on: boolean): boolean {
  if (node.node!.unschedulable === on) return false;
  node.node!.unschedulable = on;
  w.touch(node);
  return true;
}

type Event = MessageInitShape<typeof RunCommandEventSchema>;
const line = (text: string, stderr = false): Event => ({ event: { case: "output", value: create(CommandOutputSchema, { text: `${text}\n`, stderr }) } });

export function nodeService(deps: NodeDeps): Partial<ServiceImpl<typeof NodeService>> {
  return {
    async cordon(req, ctx) {
      await latency(ctx.signal);
      const { w, node } = findNode(deps, req.ref);
      deps.checkMutation(req.ref!.context, req.ref, req.confirmName);
      return { changed: setUnschedulable(w, node, req.unschedulable) };
    },

    async *drain(req, ctx): AsyncGenerator<Event> {
      await latency(ctx.signal);
      const { w, node } = findNode(deps, req.ref);
      deps.checkMutation(req.ref!.context, req.ref, req.confirmName);
      const start = Date.now();
      const argv = ["drain", node.name, "--ignore-daemonsets"];
      if (req.deleteEmptydirData) argv.push("--delete-emptydir-data");
      if (req.force) argv.push("--force");
      if (req.gracePeriodSeconds > 0) argv.push(`--grace-period=${req.gracePeriodSeconds}`);
      argv.push(`--timeout=${Math.round((req.timeoutSeconds || 300) / 60)}m0s`, `--context=${req.ref!.context}`);
      yield { event: { case: "started", value: create(CommandStartedSchema, { argv }) } };
      const exit = (code: number, error = ""): Event => ({ event: { case: "exit", value: create(CommandExitSchema, { code, error, durationMs: BigInt(Date.now() - start) }) } });

      yield line(setUnschedulable(w, node, true) ? `node/${node.name} cordoned` : `node/${node.name} already cordoned`);
      const pods = [...w.ofKind("Pod")].filter((p) => p.pod?.node === node.name && !p.deleting);
      const daemon = pods.filter((p) => p.owners[0]?.kind === "DaemonSet");
      const orphans = pods.filter((p) => !p.owners.length);
      if (orphans.length && !req.force) {
        const list = orphans.map((p) => `${p.ns}/${p.name}`).join(", ");
        yield line(`cannot drain node/${node.name} (it stays cordoned):\n  cannot delete Pods that declare no controller (use --force to override): ${list}`, true);
        yield exit(1, `cannot drain: cannot delete Pods that declare no controller (use --force to override): ${list}`);
        return;
      }
      if (daemon.length) yield line(`WARNING: ignoring DaemonSet-managed Pods: ${daemon.map((p) => `${p.ns}/${p.name}`).join(", ")}`, true);
      const evict = pods.filter((p) => !daemon.includes(p));
      yield line(evict.length ? `evicting ${evict.length} pod(s)` : "no pods to evict");
      // Like kubectl: every eviction is sent at once, then it waits for the pods to be gone.
      await sleep(250, ctx.signal);
      if (ctx.signal.aborted) return;
      guard();
      if (evict.length) yield line(evict.map((p) => `evicting pod ${p.ns}/${p.name}`).join("\n"));
      for (const p of evict) w.deleteObj(p);
      await sleep(1900, ctx.signal);
      if (ctx.signal.aborted) return;
      if (evict.length) yield line(evict.map((p) => `pod/${p.name} evicted (namespace ${p.ns})`).join("\n"));
      yield line(`node/${node.name} drained`);
      yield exit(0);
    },
  };
}
