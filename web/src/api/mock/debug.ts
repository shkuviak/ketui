// Mock DebugService (technical-specs §7.5): checks the Pod or Node like the Backend, then answers
// with the container to attach to after a short start-up delay. Images starting with "bad/" fail
// like an image that cannot be pulled. The mock world is not changed.
import { Code, ConnectError, type ServiceImpl } from "@connectrpc/connect";
import type { DebugService } from "../../gen/ketui/v1/debug_pb";
import type { ResourceRef } from "../../gen/ketui/v1/types_pb";
import { latency, suffix } from "./util";
import type { World } from "./world";

export interface DebugDeps {
  world(context: string): World;
  checkMutation(context: string, ref: ResourceRef | undefined, confirmName: string): void;
}

/** How long a mock debug container takes to start. */
export const MOCK_DEBUG_START_MS = 600;

const DEFAULT_IMAGE = "busybox:1.37";

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(t);
      reject(new ConnectError("canceled", Code.Canceled));
    });
  });
}

export function debugService(deps: DebugDeps): Partial<ServiceImpl<typeof DebugService>> {
  return {
    async debug(req, ctx) {
      await latency(ctx.signal);
      const ref = req.ref;
      if (!ref?.context || !ref.name) throw new ConnectError("ref with context and name is required", Code.InvalidArgument);
      const kind = ref.kind?.group ? "" : ref.kind?.kind;
      if (kind !== "Pod" && kind !== "Node") throw new ConnectError("only Pods and Nodes can be debugged", Code.InvalidArgument);
      deps.checkMutation(ref.context, ref, req.confirmName);
      const w = deps.world(ref.context);
      const image = req.image || DEFAULT_IMAGE;
      if (kind === "Pod") {
        const pod = w.find("Pod", ref.namespace, ref.name);
        if (!pod?.pod) throw new ConnectError(`pods "${ref.name}" not found`, Code.NotFound);
        if (pod.deleting || pod.pod.phase !== "Running") throw new ConnectError(`pod "${ref.name}" is not running (${pod.deleting ? "Terminating" : pod.pod.phase})`, Code.FailedPrecondition);
        if (req.targetContainer && !pod.pod.containers.some((c) => c.name === req.targetContainer)) {
          throw new ConnectError(`container "${req.targetContainer}" is not in pod "${ref.name}"`, Code.InvalidArgument);
        }
      } else if (!w.find("Node", "", ref.name)) {
        throw new ConnectError(`nodes "${ref.name}" not found`, Code.NotFound);
      }
      await sleep(MOCK_DEBUG_START_MS, ctx.signal);
      const container = kind === "Pod" ? `debugger-${suffix(w.r, 5)}` : "debugger";
      if (image.startsWith("bad/")) {
        throw new ConnectError(`debug container "${container}" cannot start: ErrImagePull: pull access denied for ${image}`, Code.FailedPrecondition);
      }
      if (kind === "Pod") return { namespace: ref.namespace, pod: ref.name, container, throwaway: false };
      return { namespace: req.namespace || "default", pod: `node-debugger-${ref.name.slice(0, 43)}-${suffix(w.r, 5)}`, container, throwaway: true };
    },
  };
}
