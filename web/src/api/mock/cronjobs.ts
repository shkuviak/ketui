// Mock CronJobService (technical-specs §7.4): trigger creates a Job owned by the CronJob, whose
// pod runs for a few seconds then completes; suspend flips `spec.suspend`.
import { Code, ConnectError, type ServiceImpl } from "@connectrpc/connect";
import type { CronJobService } from "../../gen/ketui/v1/cronjobs_pb";
import type { ResourceRef } from "../../gen/ketui/v1/types_pb";
import { latency, suffix } from "./util";
import type { Obj, World } from "./world";

export interface CronJobDeps {
  world(context: string): World;
  checkMutation(context: string, ref: ResourceRef | undefined, confirmName: string): void;
}

/** How long a manually triggered mock Job runs. */
export const MOCK_JOB_RUN_MS = 4000;

function findCronJob(deps: CronJobDeps, ref: ResourceRef | undefined): { w: World; cj: Obj } {
  if (!ref?.context || !ref.name || !ref.namespace) throw new ConnectError("ref with context, namespace and name is required", Code.InvalidArgument);
  if (ref.kind?.group !== "batch" || ref.kind?.kind !== "CronJob") throw new ConnectError("only CronJobs can be triggered or suspended", Code.InvalidArgument);
  const w = deps.world(ref.context);
  const cj = w.find("CronJob", ref.namespace, ref.name);
  if (!cj?.job || !cj.wl) throw new ConnectError(`cronjobs.batch "${ref.name}" not found`, Code.NotFound);
  return { w, cj };
}

function runJob(w: World, cj: Obj): Obj {
  const name = `${cj.name.slice(0, 49)}-manual-${suffix(w.r, 5)}`;
  const tpl = { ...cj.wl!.template, failure: undefined, labels: { ...cj.wl!.template.labels, "batch.kubernetes.io/job-name": name } };
  const now = new Date();
  const job = w.add({
    uid: w.uid(),
    kind: "Job",
    ns: cj.ns,
    name,
    created: now,
    rv: "",
    labels: { ...cj.labels, "batch.kubernetes.io/job-name": name },
    annotations: { "cronjob.kubernetes.io/instantiate": "manual" },
    owners: [{ kind: "CronJob", name: cj.name, uid: cj.uid, controller: true }],
    deleting: false,
    job: { completions: 1, start: now },
    wl: { replicas: 1, selector: { "batch.kubernetes.io/job-name": name }, template: tpl, revision: 1, rolling: false },
  });
  const pod = w.newPod(job, `${name}-${suffix(w.r, 5)}`, cj.ns, tpl);
  w.event(job, "Normal", "SuccessfulCreate", `Created pod: ${pod.name}`);
  setTimeout(() => {
    if (pod.deleting || !pod.pod) return;
    pod.pod.phase = "Succeeded";
    pod.pod.containers.forEach((c) => {
      c.state = "terminated:Completed";
      c.ready = false;
    });
    job.job!.end = new Date();
    w.touch(pod);
    w.touch(job);
    w.event(job, "Normal", "Completed", "Job completed");
  }, MOCK_JOB_RUN_MS);
  return job;
}

export function cronJobService(deps: CronJobDeps): Partial<ServiceImpl<typeof CronJobService>> {
  return {
    async trigger(req, ctx) {
      await latency(ctx.signal);
      const { w, cj } = findCronJob(deps, req.ref);
      deps.checkMutation(req.ref!.context, req.ref, req.confirmName);
      const job = runJob(w, cj);
      return { job: { context: req.ref!.context, kind: { group: "batch", version: "v1", kind: "Job" }, namespace: job.ns, name: job.name, uid: job.uid } };
    },

    async suspend(req, ctx) {
      await latency(ctx.signal);
      const { w, cj } = findCronJob(deps, req.ref);
      deps.checkMutation(req.ref!.context, req.ref, req.confirmName);
      if (!!cj.job!.suspend === req.suspend) return { changed: false };
      cj.job!.suspend = req.suspend;
      w.touch(cj);
      return { changed: true };
    },
  };
}
