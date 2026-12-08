// Mock of ResourceService.Search: name match over the fake cluster, ranked like the Backend
// (exact > prefix > substring > subsequence; then shorter name, name, kind, namespace).
import { isNamespaced } from "./kinds";
import type { Obj, World } from "./world";

export function matchTier(name: string, q: string): number {
  if (name === q) return 4;
  if (name.startsWith(q)) return 3;
  if (name.includes(q)) return 2;
  let i = 0;
  for (let j = 0; j < name.length && i < q.length; j++) if (name[j] === q[i]) i++;
  return i === q.length ? 1 : 0;
}

export function searchWorld(w: World, query: string, namespaces: string[], limit: number): Obj[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const scope = new Set(namespaces);
  const hits: { o: Obj; tier: number; name: string }[] = [];
  for (const o of w.objs.values()) {
    if (o.kind === "Event") continue;
    if (scope.size && isNamespaced(o.kind) && !scope.has(o.ns)) continue;
    const name = o.name.toLowerCase();
    const tier = matchTier(name, q);
    if (tier) hits.push({ o, tier, name });
  }
  hits.sort((a, b) => b.tier - a.tier || a.name.length - b.name.length || a.name.localeCompare(b.name) || a.o.kind.localeCompare(b.o.kind) || a.o.ns.localeCompare(b.o.ns));
  return hits.slice(0, limit > 0 ? limit : 50).map((h) => h.o);
}
