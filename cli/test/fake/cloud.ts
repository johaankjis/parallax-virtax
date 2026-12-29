// The harness's own adapter over the SDK: only so that wire.test.ts can be proven without cli/src/cloud.ts.
import { setTimeout as sleep } from "node:timers/promises";
import { connect, VirtaxError } from "virtax";
import { CloudError } from "../../src/types.ts";
import type { Call, Cloud, Item, Kind, MachinePhase, MachineView, Mark, PointView } from "../../src/types.ts";

const marked = (mark: Mark) => ({ name: mark.name, tags: [mark.tag], labels: { "parallax-operation": mark.tag.replace(/^parallax-/, ""), "parallax-key": mark.key } });

export async function virtaxCloud(options: { endpoint?: string; apiKey?: string } = {}): Promise<Cloud> {
  const client = await connect(options) as any;
  /** One request: abandoned when the signal aborts, and its failure put into the coordinator's words. */
  const ask = async <T>(call: Call, work: () => Promise<T>): Promise<T> => {
    const unknown = () => new CloudError("unknown", "timed-out", "no answer");
    if (call.signal.aborted) throw unknown();
    let abort!: () => void;
    const aborted = new Promise<never>((_, reject) => { abort = () => reject(unknown()); call.signal.addEventListener("abort", abort, { once: true }); });
    try {
      return await Promise.race([work(), aborted]);
    } catch (error) {
      if (!(error instanceof VirtaxError)) throw error;
      const { class: kind, code, message } = error.failure;
      throw new CloudError(kind === "missing" ? "missing" : kind === "unavailable" ? "unknown" : "refused", code, message);
    } finally {
      call.signal.removeEventListener("abort", abort);
    }
  };
  const view = (m: any): MachineView => ({
    id: m.id, name: m.name ?? "", phase: m.phase, wanted: m.wanted, tags: m.tags ?? [], labels: m.labels ?? {},
    services: (m.services ?? []).map((s: any) => s.service),
    blocks: m.devices.filter((d: any) => d.kind === "block").map((d: any) => ({ name: d.name, disk: d.disk, boot: d.name === "boot", ...(d.mountAt ? { mountAt: d.mountAt } : {}) })),
    nets: m.devices.filter((d: any) => d.kind === "net").map((d: any) => ({ name: d.name, network: d.network, ip: d.ip, names: d.names, egress: d.egress === true || d.egress === false ? d.egress : "rules" })),
  });
  const item = (kind: Kind, t: any): Item => ({
    kind, id: t.id, name: t.name ?? "", tags: t.tags ?? [], labels: t.labels ?? {},
    ...(kind === "machine" && Array.isArray(t.devices) ? { nets: t.devices.filter((d: any) => d.kind === "net").map((d: any) => d.network) } : {}),
    ...(kind === "point" && typeof t.of === "string" ? { of: t.of } : {}), ...(kind === "network" && typeof t.range === "string" ? { range: t.range } : {}),
  });
  const pointView = (p: any): PointView => ({ id: p.id, of: p.of, ready: p.ready, disks: p.disks, tags: p.tags ?? [], labels: p.labels ?? {} });
  const until = (call: Call, id: string, phase: MachinePhase) => ask(call, async () => {
    while (!call.signal.aborted && (await client.machine.get(id)).phase !== phase) await sleep(3);
  });

  return {
    version: (call) => ask(call, () => client.cluster.version()),
    memoryInUse: (call) => ask(call, async () => (await client.node.list()).reduce((sum: number, n: any) => sum + (n.usage?.memoryInUse ?? n.memoryInUse ?? 0), 0)),
    machine: (id, call) => ask(call, async () => view(await client.machine.get(id))),
    machines: (call) => ask(call, async () => (await client.machine.list()).map(view)),
    networks: (call) => ask(call, async () => (await client.network.list()).map((n: any) => ({ id: n.id, ...(n.range ? { range: n.range } : {}) }))),
    list: (call, tag) => ask(call, async () => {
      const matching = tag ? { tags: [tag] } : {};
      const of = async (kind: Kind, things: any): Promise<Item[]> => (await things.list(matching)).map((t: any) => item(kind, t));
      return (await Promise.all([of("network", client.network), of("disk", client.disk), of("point", client.point), of("machine", client.machine)])).flat();
    }),
    item: (kind, id, call) => ask(call, async () => {
      return item(kind, await client[kind].get(id));
    }),
    pause: async (id, call) => { await ask(call, () => client.machine.pause(id)); await until(call, id, "paused"); },
    resume: async (id, call) => { await ask(call, () => client.machine.resume(id)); await until(call, id, "running"); },
    capture: (id, mark, call) => ask(call, async () => pointView(await client.machine.capture(id, marked(mark)))),
    pointReady: (id, call) => ask(call, async () => pointView(await client.waitForReady(await client.point.get(id), { signal: call.signal }))),
    createNetwork: (range, mark, call) => ask(call, async () => (await client.network.create({ range, ...marked(mark) })).id),
    copyDisk: (disk, mark, call) => ask(call, async () => (await client.disk.copy(disk, marked(mark))).id),
    diskReady: async (disk, call) => { await ask(call, async () => client.waitForReady(await client.disk.get(disk), { signal: call.signal })); },
    prepareFork: (fork, call) => ask(call, async () => ({ fork, from: await client.image.point(await client.point.get(fork.point), { disk: fork.bootDisk }) })),
    createFork: ({ fork, from }, mark, call) => ask(call, async () => {
      const made = await client.machine.create({ from, ...marked(mark), devices: [
        ...fork.blocks.map((b) => client.machine.device.block(b)),
        ...fork.nets.map((n) => client.machine.device.net({ name: n.name, network: n.network, ip: n.ip, names: n.names, egress: n.egress })),
      ] });
      return made.id;
    }),
    running: (id, call) => until(call, id, "running"),
    stop: async (id, call) => { await ask(call, () => client.machine.stop(id, { force: true })); await until(call, id, "stopped"); },
    removeMachine: async (id, call) => { await ask(call, () => client.machine.remove(id)); },
    removeDisk: async (id, call) => { await ask(call, () => client.disk.remove(id)); },
    removePoint: async (id, call) => { await ask(call, () => client.point.remove(id)); },
    removeNetwork: async (id, call) => { await ask(call, () => client.network.remove(id)); },
    agent: (machine, method, request, call) => ask(call, () => client.machine.service(machine, "parallax-agent").unary(method, request, { signal: call.signal })),
    exec: (machine, command, o, call) => ask(call, async () => {
      const done = await client.machine.exec(machine, command, o);
      return { code: done.code, stdout: new TextDecoder().decode(done.output), stderr: new TextDecoder().decode(done.errors) };
    }),
    close: () => client.close(),
  };
}
