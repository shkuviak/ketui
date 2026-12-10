// Mock URLService (technical-specs §7.6): the mock's Ingresses serve 80 and 443, so each host
// opens as https. The mock world has no Gateway API kinds, so an HTTPRoute is not found.
import { Code, ConnectError, type ServiceImpl } from "@connectrpc/connect";
import type { URLService } from "../../gen/ketui/v1/urls_pb";
import { latency } from "./util";
import type { World } from "./world";

export interface URLDeps {
  world(context: string): World;
}

export function urlService(deps: URLDeps): Partial<ServiceImpl<typeof URLService>> {
  return {
    async listURLs(req, ctx) {
      await latency(ctx.signal);
      const ref = req.ref;
      if (!ref?.context || !ref.namespace || !ref.name) throw new ConnectError("ref with context, namespace and name is required", Code.InvalidArgument);
      const k = ref.kind;
      const ingress = k?.group === "networking.k8s.io" && k.kind === "Ingress";
      const route = k?.group === "gateway.networking.k8s.io" && k.kind === "HTTPRoute";
      if (!ingress && !route) throw new ConnectError("only Ingresses and HTTPRoutes serve URLs", Code.InvalidArgument);
      const o = ingress ? deps.world(ref.context).find("Ingress", ref.namespace, ref.name) : undefined;
      if (!o?.ing) throw new ConnectError(`${k?.kind} ${ref.namespace}/${ref.name} not found`, Code.NotFound);
      const urls = o.ing.hosts.filter((h) => !h.includes("*")).map((h) => `https://${h}/`);
      return { urls, reason: urls.length ? "" : "Its rules have only wildcard hosts." };
    },
  };
}
