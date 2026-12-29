// The cluster every test starts from: a group of four, two "Milestone 0" machines and things that are nobody's business.
import { FakeCluster, labels } from "./cluster.ts";
import type { Machine, Timing } from "./cluster.ts";
import type { Behaviour } from "./agent.ts";

export const MEMBERS = ["alpha", "bravo", "carol", "delta"] as const;

export interface World {
  cluster: FakeCluster;
  /** Member name to original machine ID. */
  ids: Record<string, string>;
  protect: string[];
  /** Everything that must never change, as it was. */
  untouched: Map<string, string>;
  /** Adds something that must never change. */
  plant(id: string): void;
}

export function snapshot(cluster: FakeCluster, id: string): string {
  const machine = cluster.machinesById.get(id);
  if (machine) {
    const { phase, wanted, ...view } = cluster.view(machine);
    return JSON.stringify(cluster.originals.has(id) ? view : { ...view, phase, wanted });
  }
  const thing = cluster.disks.get(id) ?? cluster.points.get(id) ?? cluster.nets.get(id);
  if (!thing) return "gone";
  const { born: _born, ...rest } = thing as unknown as Record<string, unknown>;
  delete rest["agent"];
  return JSON.stringify(rest);
}

export function world(options: { timing?: Partial<Timing>; behaviour?: Partial<Behaviour>; members?: readonly string[] } = {}): World {
  const cluster = new FakeCluster(options.timing, options.behaviour);
  const members = options.members ?? MEMBERS;
  const lan = cluster.addNetwork("lan", "10.1.0.0/24");
  const ids: Record<string, string> = {};
  members.forEach((name, n) => {
    // Originals carry labels of their own, one of which looks like ours: points and forks inherit them.
    const m = cluster.addMachine(name, { network: lan, ip: `10.1.0.${11 + n}`, data: n === 0, services: ["parallax-agent"],
      labels: { app: "shop", "parallax-operation": "op-0000000000000000", "parallax-key": `machine-${name}` } });
    ids[name] = m.id;
    cluster.originals.set(m.id, name);
  });
  const pairs = [[0, 1], [0, 2], [1, 3], [2, 3]] as const;
  cluster.connections.push(...pairs.filter(([a, b]) => a < members.length && b < members.length)
    .map(([a, b], n) => ({ a: members[a]!, aPort: 40000 + n, b: members[b]!, bPort: 5432 })));

  const m0 = cluster.addNetwork("m0net", "10.2.0.0/24");
  const protect = ["milestone0-a", "milestone0-b"].map((name, n) => cluster.addMachine(name, { network: m0, ip: `10.2.0.${10 + n}`, data: true }).id);
  const other = cluster.addNetwork("other", "10.64.0.0/16", ["team-a"]);
  const bystander = cluster.addMachine("bystander", { network: other, ip: "10.64.0.9", services: ["parallax-agent"], tags: ["team-a"] });
  cluster.addDisk("scratch", ["team-a"]);
  cluster.addPoint(cluster.machinesById.get(ids[members[0]!]!)!, "nightly-backup", ["backup"], { "parallax-key": "point-alpha" });
  cluster.addPoint(bystander, "bystander-point");

  const untouched = new Map<string, string>();
  const plant = (id: string) => { untouched.set(id, snapshot(cluster, id)); };
  for (const item of cluster.items()) plant(item.id);
  return { cluster, ids, protect, untouched, plant };
}

/** A machine that looks like ours in every way but the operation's tag, or the other way round. */
export function decoy(w: World, name: string, tags: string[], marks: Record<string, string>): Machine {
  const m = w.cluster.addMachine(name, { tags, labels: marks });
  w.plant(m.id);
  w.plant(m.blocks[0]!.disk);
  return m;
}
export { labels };
