// Mock CommandService (technical-specs §7.2): the built-in Flux presets plus two example user
// commands. Nothing runs: Flux commands on the mock Kustomizations print what the flux CLI would
// and really suspend / resume the object, so the table updates.
import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { Code, ConnectError, type ServiceImpl } from "@connectrpc/connect";
import { CommandExitSchema, CommandOutputSchema, CommandSchema, CommandStartedSchema, type Command, type CommandService, RunCommandEventSchema, WatchCommandsResponseSchema } from "../../gen/ketui/v1/commands_pb";
import { KindRefSchema, type ResourceRef } from "../../gen/ketui/v1/types_pb";
import { kindDef } from "./kinds";
import { guard, latency, sleep } from "./util";
import type { Obj, World } from "./world";

export interface CommandDeps {
  world(context: string): World;
  findRef(w: World, ref: ResourceRef | undefined): Obj | undefined;
  checkMutation(context: string, ref: ResourceRef | undefined, confirmName: string): void;
}

const FLUX_FAMILIES: Array<{ id: string; prefix: string[]; kinds: Array<[string, string]> }> = [
  { id: "", prefix: [], kinds: [["kustomize.toolkit.fluxcd.io", "Kustomization"], ["helm.toolkit.fluxcd.io", "HelmRelease"]] },
  {
    id: "-source",
    prefix: ["source"],
    kinds: ["GitRepository", "HelmRepository", "OCIRepository", "Bucket", "HelmChart"].map((k): [string, string] => ["source.toolkit.fluxcd.io", k]),
  },
  { id: "-image", prefix: ["image"], kinds: [["image.toolkit.fluxcd.io", "ImageRepository"], ["image.toolkit.fluxcd.io", "ImageUpdateAutomation"]] },
];

const FLUX_VERBS = [
  { verb: "reconcile", label: "Reconcile", key: "r", description: "Trigger a reconciliation now" },
  { verb: "suspend", label: "Suspend", key: "s", description: "Suspend reconciliation" },
  { verb: "resume", label: "Resume", key: "u", description: "Resume reconciliation (and wait for it)" },
];

const kindRef = (group: string, kind: string) => create(KindRefSchema, { group, kind });

function buildCommands(): Command[] {
  const out: Command[] = [];
  for (const fam of FLUX_FAMILIES) {
    for (const v of FLUX_VERBS) {
      const args = [v.verb, ...fam.prefix, "{{.FluxKind}}", "{{.Name}}", "-n", "{{.Namespace}}", "--context", "{{.Context}}"];
      if (v.verb === "reconcile" && !fam.id) args.push("--with-source");
      out.push(
        create(CommandSchema, {
          id: `flux-${v.verb}${fam.id}`,
          label: v.label,
          description: v.description,
          key: v.key,
          kinds: fam.kinds.map(([g, k]) => kindRef(g, k)),
          command: "flux",
          args,
          mutating: true,
          output: "dock",
          timeoutSeconds: 300,
          builtin: true,
          available: true,
        }),
      );
    }
  }
  // Read-only inspection and HelmRelease recovery (mirrors config.BuiltinCommands).
  const allFlux = FLUX_FAMILIES.flatMap((f) => f.kinds.map(([g, k]) => kindRef(g, k)));
  const target = ["-n", "{{.Namespace}}", "--context", "{{.Context}}"];
  const hr = [kindRef("helm.toolkit.fluxcd.io", "HelmRelease")];
  const builtin = (id: string, label: string, key: string, description: string, kinds: ReturnType<typeof kindRef>[], args: string[], mutating = false) =>
    create(CommandSchema, { id, label, key, description, kinds, command: "flux", args, mutating, output: "dock", timeoutSeconds: 300, builtin: true, available: true });
  out.push(
    builtin("flux-tree", "Tree", "t", "The resources this Kustomization manages", [kindRef("kustomize.toolkit.fluxcd.io", "Kustomization")], ["tree", "kustomization", "{{.Name}}", ...target]),
    builtin("flux-events", "Events", "e", "Flux events for this object", allFlux, ["events", "--for", "{{.Kind}}/{{.Name}}", ...target]),
    builtin("flux-logs", "Controller logs", "l", "Flux controller logs about this object", allFlux, ["logs", "--kind", "{{.Kind}}", "--name", "{{.Name}}", ...target]),
    builtin("flux-trace", "Trace (managed by)", "m", "Which Flux objects manage this resource, up to its source", [], [
      "trace", "{{.Name}}", "--kind", "{{.Kind}}", "--api-version", "{{.APIVersion}}", "{{if .Namespace}}--namespace={{.Namespace}}{{end}}", "--context", "{{.Context}}",
    ]),
    builtin("flux-reconcile-force", "Reconcile (force upgrade)", "f", "Upgrade the Helm release even if nothing changed", hr, ["reconcile", "helmrelease", "{{.Name}}", ...target, "--force"], true),
    builtin("flux-reconcile-reset", "Reconcile (reset retries)", "x", "Clear the failure count of a failed install or upgrade, then retry (flux 2.3+)", hr, ["reconcile", "helmrelease", "{{.Name}}", ...target, "--reset"], true),
  );
  out.push(
    create(CommandSchema, {
      id: "kubectl-events",
      label: "Events (kubectl)",
      description: "kubectl events for this resource",
      key: "v",
      command: "kubectl",
      args: ["events", "--for", "{{.Kind}}/{{.Name}}", "-n", "{{.Namespace}}", "--context", "{{.Context}}"],
      mutating: false,
      output: "dock",
      timeoutSeconds: 60,
      available: true,
    }),
    create(CommandSchema, {
      id: "stern",
      label: "Tail with stern",
      key: "t",
      kinds: [kindRef("", "Pod"), kindRef("apps", "Deployment")],
      command: "stern",
      args: ["{{.Name}}", "-n", "{{.Namespace}}", "--context", "{{.Context}}"],
      mutating: false,
      output: "dock",
      timeoutSeconds: 300,
      available: false,
      unavailableReason: "stern not found on the Backend's PATH",
    }),
  );
  return out;
}

const COMMANDS = buildCommands();

const FLUX_NOUN: Record<string, string> = {
  Kustomization: "kustomization",
  HelmRelease: "helmrelease",
  GitRepository: "git",
  HelmRepository: "helm",
  OCIRepository: "oci",
  Bucket: "bucket",
  HelmChart: "chart",
  ImageRepository: "repository",
  ImageUpdateAutomation: "update",
};

function applies(c: Command, group: string, kind: string): boolean {
  return !c.kinds.length || c.kinds.some((k) => k.group.toLowerCase() === group.toLowerCase() && k.kind.toLowerCase() === kind.toLowerCase());
}

function render(c: Command, ref: ResourceRef): string[] {
  const kind = ref.kind?.kind ?? "";
  const vars: Record<string, string> = {
    Name: ref.name,
    Namespace: ref.namespace,
    Context: ref.context,
    Kind: kind,
    Group: ref.kind?.group ?? "",
    Version: kindDef(kind)?.version ?? ref.kind?.version ?? "",
    Resource: kindDef(kind)?.resource ?? "",
    Kubeconfig: "",
    FluxKind: FLUX_NOUN[kind] ?? "",
  };
  vars.APIVersion = vars.Group ? `${vars.Group}/${vars.Version}` : vars.Version;
  const one = (a: string) =>
    a
      .replace(/\{\{\s*if\s+\.(\w+)\s*\}\}(.*?)\{\{\s*end\s*\}\}/g, (_, k: string, inner: string) => (vars[k] ? inner : ""))
      .replace(/\{\{\s*\.(\w+)\s*\}\}/g, (_, k: string) => vars[k] ?? "");
  return [c.command, ...c.args.flatMap((a) => (a !== "" && one(a) === "" ? [] : [one(a)]))];
}

interface Line {
  text: string;
  stderr?: boolean;
  delay?: number;
  /** Runs when the line is printed (the object changes then, like with the real CLI). */
  effect?: () => void;
}

const out = (text: string, delay = 150, effect?: () => void): Line => ({ text, delay, effect });
const err = (text: string, delay = 150): Line => ({ text, stderr: true, delay });

/** What `flux <verb> kustomization` prints, and its effect on the mock object. */
function fluxScript(verb: string, w: World, o: Obj): { lines: Line[]; code: number } {
  const f = o.flux!;
  const done = (ok: boolean, delay: number) => (ok ? out(`✔ applied revision ${f.revision}`, delay) : err(`✗ ${f.message}`, delay));
  switch (verb) {
    case "suspend":
      return {
        lines: [out(`► suspending kustomization ${o.name} in ${o.ns} namespace`), out("✔ kustomization suspended", 300, () => setSuspended(w, o, true))],
        code: 0,
      };
    case "resume":
      return {
        lines: [
          out(`► resuming kustomization ${o.name} in ${o.ns} namespace`),
          out("✔ kustomization resumed", 300, () => setSuspended(w, o, false)),
          out("◎ waiting for Kustomization reconciliation", 200),
          ...(f.ready ? [out("✔ Kustomization reconciliation completed", 1400)] : []),
          done(f.ready, f.ready ? 100 : 1400),
        ],
        code: f.ready ? 0 : 1,
      };
    default:
      if (f.suspended) return { lines: [err("✗ resource is suspended", 200)], code: 1 };
      return {
        lines: [
          out(`► annotating GitRepository ${f.source} in ${o.ns} namespace`),
          out("✔ GitRepository annotated", 250),
          out("◎ waiting for GitRepository reconciliation"),
          out(`✔ fetched revision ${f.revision}`, 1100),
          out(`► annotating Kustomization ${o.name} in ${o.ns} namespace`, 100),
          out("✔ Kustomization annotated", 250, () => setReconciled(w, o)),
          out("◎ waiting for Kustomization reconciliation"),
          done(f.ready, 1500),
        ],
        code: f.ready ? 0 : 1,
      };
  }
}

/** `flux tree kustomization`: the objects it manages (the mock's workloads of the namespaces it "owns"). */
function treeScript(w: World, o: Obj): { lines: Line[]; code: number } {
  const ns = o.name === "apps" ? ["payments", "checkout"] : o.name === "monitoring" ? ["monitoring"] : o.name === "infrastructure" ? ["cert-manager", "shared"] : [];
  if (o.name === "flux-system") {
    const children = [...w.ofKind("Kustomization")].filter((k) => k !== o).map((k) => k.name);
    return { lines: [out(`Kustomization/flux-system/${o.name}`), ...children.map((n, i) => out(`${i === children.length - 1 ? "└──" : "├──"} Kustomization/flux-system/${n}`, 60))], code: 0 };
  }
  const items: string[] = [];
  for (const n of ns) {
    items.push(`Namespace/${n}`);
    for (const kind of ["Deployment", "StatefulSet", "Service", "ConfigMap"]) for (const x of w.ofKind(kind)) if (x.ns === n) items.push(`${kind}/${n}/${x.name}`);
  }
  return { lines: [out(`Kustomization/${o.ns}/${o.name}`), ...items.map((t, i) => out(`${i === items.length - 1 ? "└──" : "├──"} ${t}`, 20))], code: 0 };
}

/** `flux trace`: which Kustomization manages an object (by namespace in the mock). */
function traceScript(w: World, o: Obj | undefined, ref: ResourceRef): { lines: Line[]; code: number } {
  const kind = ref.kind?.kind ?? "";
  const owner = o?.flux ? (o.name === "flux-system" ? undefined : "flux-system") : ({ payments: "apps", checkout: "apps", monitoring: "monitoring", "cert-manager": "infrastructure", shared: "infrastructure" } as Record<string, string>)[ref.namespace];
  const ks = owner ? w.find("Kustomization", "flux-system", owner) : undefined;
  if (!o || !ks?.flux) {
    return { lines: [err(`✗ object '${kind}/${ref.name}' is not managed by Flux`, 300)], code: 1 };
  }
  const f = ks.flux;
  const where = ref.namespace ? `\nNamespace:     ${ref.namespace}` : "";
  return {
    lines: [
      out(`\nObject:        ${kind}/${ref.name}${where}\nStatus:        Managed by Flux`, 300),
      out(`---\nKustomization: ${ks.name}\nNamespace:     ${ks.ns}\nPath:          ${f.path}\nRevision:      ${f.revision}\nStatus:        ${f.suspended ? "Suspended" : f.ready ? "Last reconciled at " + f.lastReconcile.toISOString() : "Failed"}\nMessage:       ${f.message}`, 150),
      out(`---\nGitRepository: flux-system\nNamespace:     flux-system\nURL:           ssh://git@github.com/acme/fleet\nBranch:        main\nRevision:      ${f.revision}\nStatus:        Last reconciled at ${f.lastReconcile.toISOString()}\nMessage:       stored artifact for revision '${f.revision}'`, 150),
    ],
    code: 0,
  };
}

function setSuspended(w: World, o: Obj, suspended: boolean) {
  o.flux!.suspended = suspended;
  setReconciled(w, o);
}

function setReconciled(w: World, o: Obj) {
  o.flux!.lastReconcile = new Date();
  w.touch(o);
}

export function commandService(deps: CommandDeps): Partial<ServiceImpl<typeof CommandService>> {
  return {
    async *watchCommands(_req, ctx): AsyncGenerator<MessageInitShape<typeof WatchCommandsResponseSchema>> {
      await latency(ctx.signal);
      yield { commands: COMMANDS, error: "", path: "~/.config/ketui/commands.yaml" };
      // commands.yaml never changes in the mock: keep the stream open, like the Backend.
      while (!ctx.signal.aborted) {
        await sleep(60_000, ctx.signal);
        guard();
      }
    },

    async *runCommand(req, ctx): AsyncGenerator<MessageInitShape<typeof RunCommandEventSchema>> {
      await latency(ctx.signal);
      const ref = req.ref;
      if (!ref?.context || !ref.name || !ref.kind?.kind) throw new ConnectError("ref with context, kind and name is required", Code.InvalidArgument);
      const c = COMMANDS.find((x) => x.id === req.commandId);
      if (!c) throw new ConnectError(`unknown command "${req.commandId}"`, Code.InvalidArgument);
      if (!applies(c, ref.kind.group, ref.kind.kind)) throw new ConnectError(`command ${c.id} does not apply to ${ref.kind.kind}`, Code.InvalidArgument);
      if (c.mutating) deps.checkMutation(ref.context, ref, req.confirmName);
      if (!c.available) throw new ConnectError(c.unavailableReason, Code.FailedPrecondition);

      const start = Date.now();
      yield { event: { case: "started", value: create(CommandStartedSchema, { argv: render(c, ref) }) } };
      const w = deps.world(ref.context);
      const o = deps.findRef(w, ref);
      let script: { lines: Line[]; code: number };
      if (c.id === "flux-trace") {
        script = traceScript(w, o, ref);
      } else if (c.id === "flux-tree" && o?.flux) {
        script = treeScript(w, o);
      } else if (c.id === "flux-events" && o?.flux) {
        const f = o.flux;
        script = {
          lines: [
            out("LAST SEEN\tTYPE   \tREASON                 \tOBJECT                       \tMESSAGE"),
            out(`4m       \tNormal \tReconciliationSucceeded\tKustomization/${o.name}\tReconciliation finished in 1.2s, next run in 10m0s`, 200),
            f.ready ? out(`4m       \tNormal \tProgressing            \tKustomization/${o.name}\tApplied revision: ${f.revision}`, 50) : err(`2m       \tWarning\tBuildFailed            \tKustomization/${o.name}\t${f.message}`, 50),
          ],
          code: 0,
        };
      } else if (c.id === "flux-logs" && o?.flux) {
        const ts = new Date(Date.now() - 4 * 60_000).toISOString();
        script = {
          lines: [
            out(`${ts} info Kustomization/${o.name}.${o.ns} - server-side apply completed`),
            o.flux.ready
              ? out(`${ts} info Kustomization/${o.name}.${o.ns} - Reconciliation finished in 1.2s, next run in 10m0s`, 120)
              : err(`${ts} error Kustomization/${o.name}.${o.ns} - Reconciliation failed after 310ms, next try in 10m0s`, 120),
          ],
          code: 0,
        };
      } else if (c.id.startsWith("flux-") && o?.flux) {
        script = fluxScript(c.id.slice("flux-".length).replace(/-.*/, ""), w, o);
      } else if (c.id === "kubectl-events") {
        script = {
          lines: [out("LAST SEEN   TYPE     REASON    OBJECT   MESSAGE"), out(`4m          Normal   Synced    ${ref.kind.kind.toLowerCase()}/${ref.name}   (mock) nothing to report`, 300)],
          code: 0,
        };
      } else {
        script = { lines: [out(`(mock) would run: ${render(c, ref).join(" ")}`)], code: 0 };
      }
      for (const l of script.lines) {
        await sleep(l.delay ?? 150, ctx.signal);
        if (ctx.signal.aborted) return;
        guard();
        l.effect?.();
        yield { event: { case: "output", value: create(CommandOutputSchema, { text: `${l.text}\n`, stderr: !!l.stderr }) } };
      }
      yield { event: { case: "exit", value: create(CommandExitSchema, { code: script.code, durationMs: BigInt(Date.now() - start) }) } };
    },
  };
}
