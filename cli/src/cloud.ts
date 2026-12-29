/** The official SDK, narrowed to what the coordinator may ask. The only file that uses it. Written for Virtax 0.1.19. */
import { VirtaxError, connect, type Arrival, type Client, type DiskId, type Machine, type MachineId, type NetworkId, type Point, type PointId } from "virtax";
import { LABEL_KEY, LABEL_OPERATION } from "./operation.ts";
import { within } from "./scope.ts";
import { CloudError, type Call, type Cloud, type ExecOptions, type ExecResult, type Item, type Kind, type MachineView, type Mark, type NewFork, type PointView, type PreparedFork } from "./types.ts";

const SERVICE = "parallax-agent";
const machineId = (id: string) => id as MachineId, diskId = (id: string) => id as DiskId, pointId = (id: string) => id as PointId, networkId = (id: string) => id as NetworkId;

/** Milliseconds for the first answer of the API. */
const CONNECT = 30_000;

/** Everything that is not a clear no is `unknown`. */
export function translated(error: unknown): CloudError {
  if (error instanceof CloudError) return error;
  if (!(error instanceof VirtaxError)) return new CloudError("unknown", "error", error instanceof Error ? error.message : String(error));
  const { failure } = error, why = "why" in failure && typeof failure.why === "string" ? `: ${failure.why}` : "";
  const kind = failure.class === "unavailable" ? "unknown" : failure.class === "missing" ? "missing" : "refused";
  return new CloudError(kind, failure.code, failure.message + why);
}

/** Answers at once when the signal aborts: not every call of the SDK takes one. */
async function heeding<T>({ signal }: Call, work: () => Promise<T>): Promise<T> {
  let abort!: () => void;
  const aborted = new Promise<never>((_, reject) => (abort = () => reject(new CloudError("unknown", "cancelled", "given up before an answer came"))));
  aborted.catch(() => {});
  if (signal.aborted) throw new CloudError("refused", "not-sent", "given up before it was asked");
  signal.addEventListener("abort", abort, { once: true });
  try {
    const working = work();
    working.catch(() => {});
    return await Promise.race([working, aborted]);
  } catch (error) {
    throw translated(error);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

/** The SDK leaves the event stream of a wait open unless its signal aborts, also after it has answered. */
async function watching<T>({ signal }: Call, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const own = new AbortController();
  try {
    return await work(AbortSignal.any([signal, own.signal]));
  } finally {
    own.abort();
  }
}

/** What marks a thing as an operation's. */
export const marked = (mark: Mark) => ({ name: mark.name, tags: [mark.tag], labels: { [LABEL_OPERATION]: mark.tag.replace(/^parallax-/, ""), [LABEL_KEY]: mark.key } });

function machineView(m: Machine): MachineView {
  return {
    id: m.id, name: m.name ?? "", phase: m.phase, wanted: m.wanted,
    nets: m.devices.flatMap((d) => (d.kind !== "net" ? [] : [{ name: d.name, network: d.network, ip: d.ip, names: [...d.names], egress: typeof d.egress === "boolean" ? d.egress : ("rules" as const) }])),
    blocks: m.devices.flatMap((d) => (d.kind !== "block" ? [] : [{ name: d.name, disk: d.disk, boot: d.boot, ...(d.mountAt === undefined ? {} : { mountAt: d.mountAt }) }])),
    services: m.kind === "oci" ? m.services.map((s) => s.service) : [], tags: [...(m.tags ?? [])], labels: { ...m.labels },
  };
}

/** A thing as it is listed, with where it is: the networks of a machine, the machine of a point, the range of a network. */
function item(kind: Kind, t: { readonly id: string; readonly name?: string | undefined; readonly tags?: readonly string[] | undefined; readonly labels?: Readonly<Record<string, string>> | undefined }): Item {
  const where = t as { readonly devices?: readonly { readonly kind: string; readonly network?: string }[]; readonly of?: string; readonly range?: string };
  return {
    kind, id: t.id, name: t.name ?? "", tags: [...(t.tags ?? [])], labels: { ...t.labels },
    ...(kind === "machine" && Array.isArray(where.devices) ? { nets: where.devices.flatMap((d) => (d.kind === "net" && typeof d.network === "string" ? [d.network] : [])) } : {}),
    ...(kind === "point" && typeof where.of === "string" ? { of: where.of } : {}),
    ...(kind === "network" && typeof where.range === "string" ? { range: where.range } : {}),
  };
}

const pointView = (p: Point): PointView => ({ id: p.id, of: p.of, ready: p.ready, disks: { ...p.disks }, tags: [...(p.tags ?? [])], labels: { ...p.labels } });

function arrived(arrival: Arrival): void {
  if ("arrived" in arrival) return;
  // Something else was asked of the machine meanwhile, or the cluster gave up: where it ends has to be read.
  throw new CloudError("unknown", "calledOff" in arrival ? "called-off" : "overtaken", "calledOff" in arrival ? arrival.why : "something else was asked of the machine meanwhile");
}

/**
 * No request here can be taken back once it is begun, and none carries anything by which the cluster could refuse it later: Virtax 0.1.19 has no request
 * ID, no deadline and no condition on a pause, a resume or a creation, and the SDK repeats a request for up to ten seconds while no control node leads,
 * whether or not anyone still waits for it. So a call that ends as `unknown` says only that: its request may arrive at any later time.
 */
export class VirtaxCloud implements Cloud {
  readonly client: Client;
  constructor(client: Client) {
    this.client = client;
  }

  /** Every request that changes something goes through here, also one this interface does not have and that is asked of the SDK directly. */
  change<T>(call: Call, work: () => Promise<T>): Promise<T> {
    return heeding(call, work);
  }

  version(call: Call): Promise<{ build: string }> {
    return heeding(call, async () => {
      const { build, differing } = await this.client.cluster.version();
      return { build: differing.length > 0 ? `${build} (nodes differ)` : build };
    });
  }
  memoryInUse(call: Call): Promise<number> {
    return heeding(call, async () => {
      const workers = await this.client.node.list({ kind: "worker" });
      if (workers.length === 0 || workers.some((w) => w.memoryInUse === undefined)) throw new CloudError("unknown", "not-said", "a worker has not said how much memory is in use");
      return workers.reduce((sum, w) => sum + w.memoryInUse!, 0);
    });
  }

  machine(id: string, call: Call): Promise<MachineView> {
    return heeding(call, async () => machineView(await this.client.machine.get(machineId(id))));
  }
  machines(call: Call): Promise<MachineView[]> {
    return heeding(call, async () => (await this.client.machine.list()).map(machineView));
  }
  networks(call: Call): Promise<{ id: string; range?: string }[]> {
    return heeding(call, async () => (await this.client.network.list()).map((n) => ({ id: n.id, ...(n.range === undefined ? {} : { range: n.range }) })));
  }
  list(call: Call, tag?: string): Promise<Item[]> {
    return heeding(call, async () => {
      const matching = tag === undefined ? {} : { tags: [tag] };
      const [networks, disks, points, machines] = await Promise.all([
        this.client.network.list(matching), this.client.disk.list(matching), this.client.point.list(matching), this.client.machine.list(matching)]);
      return [...networks.map((t) => item("network", t)), ...disks.map((t) => item("disk", t)), ...points.map((t) => item("point", t)), ...machines.map((t) => item("machine", t))];
    });
  }

  item(kind: Kind, id: string, call: Call): Promise<Item> {
    return heeding(call, async () => {
      const { client } = this;
      return item(kind, kind === "network" ? await client.network.get(networkId(id)) : kind === "disk" ? await client.disk.get(diskId(id))
        : kind === "point" ? await client.point.get(pointId(id)) : await client.machine.get(machineId(id)));
    });
  }

  /** The request alone, without the SDK's wait for the machine to arrive: that would make one answer of two, and hide which of them is missing. */
  pause(machine: string, call: Call): Promise<void> {
    return this.change(call, async () => {
      await this.client.machine.pause(machineId(machine));
    });
  }
  resume(machine: string, call: Call): Promise<void> {
    return this.change(call, async () => {
      await this.client.machine.resume(machineId(machine));
    });
  }
  capture(machine: string, mark: Mark, call: Call): Promise<PointView> {
    return this.change(call, async () => pointView(await this.client.machine.capture(machineId(machine), marked(mark))));
  }
  pointReady(point: string, call: Call): Promise<PointView> {
    return heeding(call, async () => pointView(await this.client.waitForReady(await this.client.point.get(pointId(point)), { signal: call.signal })));
  }

  createNetwork(range: string, mark: Mark, call: Call): Promise<string> {
    return this.change(call, async () => (await this.client.network.create({ range, ...marked(mark) })).id);
  }
  copyDisk(disk: string, mark: Mark, call: Call): Promise<string> {
    return this.change(call, async () => (await this.client.disk.copy(diskId(disk), marked(mark))).id);
  }
  diskReady(disk: string, call: Call): Promise<void> {
    return heeding(call, async () => {
      await this.client.waitForReady(await this.client.disk.get(diskId(disk)), { signal: call.signal });
    });
  }
  prepareFork(fork: NewFork, call: Call): Promise<PreparedFork> {
    return heeding(call, async () => {
      const point = await this.client.point.get(pointId(fork.point));
      if (point.kind !== "oci") throw new CloudError("refused", "not-oci", "only machines made from container images can be forked");
      return { fork, from: await this.client.image.point(point, { disk: diskId(fork.bootDisk), signal: call.signal }) };
    });
  }
  /** One request and nothing before it. */
  createFork({ fork, from }: PreparedFork, mark: Mark, call: Call): Promise<string> {
    return this.change(call, async () => {
      const { block, net } = this.client.machine.device;
      const made = await this.client.machine.create({
        from: from as Awaited<ReturnType<Client["image"]["point"]>>, ...marked(mark),
        devices: [
          ...fork.blocks.map((b) => block({ name: b.name, disk: diskId(b.disk), ...(b.mountAt === undefined ? {} : { mountAt: b.mountAt }) })),
          ...fork.nets.map((n) => net({ name: n.name, network: networkId(n.network), ip: n.ip, names: [...n.names], egress: n.egress })),
        ],
      });
      return made.id;
    });
  }
  running(machine: string, call: Call): Promise<void> {
    return heeding(call, () => watching(call, async (signal) => {
      await this.client.machine.until(machineId(machine), "running", { signal });
    }));
  }

  stop(machine: string, call: Call): Promise<void> {
    return this.change(call, async () => {
      try {
        await watching(call, async (signal) => arrived(await this.client.machine.stop(machineId(machine), { force: true, wait: true, signal })));
      } catch (error) {
        if ((await this.client.machine.get(machineId(machine))).phase !== "stopped") throw error;
      }
    });
  }
  removeMachine(machine: string, call: Call): Promise<void> {
    return this.change(call, async () => {
      await this.client.machine.remove(machineId(machine));
    });
  }
  removeDisk(disk: string, call: Call): Promise<void> {
    return this.change(call, () => this.client.disk.remove(diskId(disk)));
  }
  removePoint(point: string, call: Call): Promise<void> {
    return this.change(call, () => this.client.point.remove(pointId(point)));
  }
  removeNetwork(network: string, call: Call): Promise<void> {
    return this.change(call, () => this.client.network.remove(networkId(network)));
  }

  async agent(machine: string, method: string, request: Uint8Array, call: Call): Promise<Uint8Array> {
    try {
      return await this.change(call, () => this.client.machine.service(machineId(machine), SERVICE).unary(method, request, { signal: call.signal }));
    } catch (error) {
      const failure = translated(error);
      // `missing` is the agent's word for a generation it does not know. A service that does not answer says nothing about that.
      if (failure.kind === "missing" && !["generation-not-found", "no-such-machine"].includes(failure.code)) throw new CloudError("unknown", failure.code, failure.message);
      throw failure;
    }
  }
  exec(machine: string, command: readonly string[], options: ExecOptions, call: Call): Promise<ExecResult> {
    return heeding(call, async () => {
      const { code, output, errors } = await this.client.machine.exec(machineId(machine), command, { signal: call.signal, ...options });
      return { code, stdout: new TextDecoder().decode(output), stderr: new TextDecoder().decode(errors) };
    });
  }
  close(): Promise<void> {
    return this.client.close();
  }
}

/** Reads `VIRTAX_API` and `VIRTAX_API_KEY` for what is not given, as the SDK does. */
export async function virtaxCloud(options: { endpoint?: string; apiKey?: string } = {}): Promise<Cloud> {
  // Anything else gRPC refuses with a message that has the whole key in it.
  const key = options.apiKey ?? process.env["VIRTAX_API_KEY"];
  if (key && !/^[\x21-\x7e]+$/.test(key)) throw new CloudError("refused", "bad-key", "the API key has a space, a line break or another character that no key has");
  try {
    // The SDK waits without end for an API that takes the connection and does not answer. What it still tries then keeps the process alive: the caller has to end it.
    return new VirtaxCloud(await within(CONNECT, [], () => connect(options)));
  } catch (error) {
    throw translated(error);
  }
}
