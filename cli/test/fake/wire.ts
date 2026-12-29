// The SDK's fake control plane, real gRPC, with a simulated agent in every machine behind Inside.Call.
import * as grpc from "@grpc/grpc-js";
import { connect } from "virtax";
import { control, Failed } from "virtax/testing";
import { AgentError, BEHAVIOUR, SimAgent } from "./agent.ts";
import type { AgentImage, Connection } from "./agent.ts";
import { MEMBERS } from "./world.ts";

// An address of this process's own in loopback: a child process reaches it by the SDK's ordinary way, on its ordinary port.
const address = `127.${1 + (process.pid >> 16) % 200}.${(process.pid >> 8) % 256}.${1 + process.pid % 250}`;
export const access = { endpoint: address, apiKey: "test" };
// Whatever a coordinator or an adapter reads from the environment leads here too, and nowhere else.
process.env["VIRTAX_API"] = address;
process.env["VIRTAX_API_KEY"] = "test";

const CODES = { invalid_argument: grpc.status.INVALID_ARGUMENT, not_found: grpc.status.NOT_FOUND, already_exists: grpc.status.ALREADY_EXISTS, failed_precondition: grpc.status.FAILED_PRECONDITION };

export async function wireFake() {
  const members: readonly string[] = MEMBERS;
  const connections: Connection[] = ([[0, 1], [0, 2], [1, 3], [2, 3]] as const).map(([a, b], n) => ({ a: members[a]!, aPort: 40000 + n, b: members[b]!, bPort: 5432 }));
  interface Guest { agent: SimAgent; ran: number }
  const guests = new Map<string, Guest>();
  const images = new Map<string, AgentImage>();
  let created = 0;
  let last = performance.now();

  const fake = await control({ address, port: 7400, dial: false, handlers: {
    "Inside.Call": (call: any) => new Promise<void>((resolve, reject) => {
      call.sendMetadata(new grpc.Metadata());
      let start: { machine: string; method: string } | undefined;
      const parts: Buffer[] = [];
      call.on("data", (r: any) => { if (r.start) start = r.start; else if (r.chunk) parts.push(Buffer.from(r.chunk.bytes)); });
      call.on("cancelled", () => resolve());
      call.on("end", () => {
        tick();
        const machine = fake.state["machines"].get(start!.machine);
        if (!machine) return reject(new Failed("missing", "no such machine", { machine: start!.machine }));
        // A paused or stopped guest does not answer.
        if (machine.phase !== "PHASE_RUNNING") return;
        const guest = guests.get(start!.machine)!;
        if (guest.agent.configured === null && !guest.agent.restored && machine.inside.services.some((s: any) => s.service === "parallax-agent")) guest.agent.configured = start!.machine;
        try {
          call.write({ bytes: guest.agent.handle(start!.method.split("/").pop()!, Buffer.concat(parts)) });
          resolve();
        } catch (error) {
          reject(error instanceof AgentError ? Object.assign(new Error(error.message), { code: CODES[error.code] }) : error);
        }
      });
    }),
  } });
  fake.state["controls"][0].at = address;
  // The second worker of the SDK's fake never says how much memory is in use.
  for (const m of fake.state["members"]) if (m.node.worker) m.memory_in_use ??= 1024 ** 3;

  /** Moves the guests' clocks, takes an agent's state at a capture and gives it to the fork. */
  function tick(): void {
    const now = performance.now();
    const state = fake.state;
    for (const [id, m] of state["machines"] as Map<string, any>) {
      let guest = guests.get(id);
      if (!guest) {
        const made: Guest = { ran: 0, agent: undefined as never };
        const ip = () => m.shape.devices.find((d: any) => d.net)?.net.address ?? "";
        made.agent = new SimAgent(null, { clock: () => made.ran, address: ip }, connections, BEHAVIOUR);
        const creations = fake.server.calls.filter((c) => c.method === "Machine.Create");
        const from = (creations[created++]?.request as any)?.start;
        if (from?.from === "point") {
          const image = images.get(from.point.point)!;
          made.ran = image.time;
          made.agent.adopt(image);
        }
        guests.set(id, guest = made);
      } else if (m.phase === "PHASE_RUNNING") guest.ran += now - last;
    }
    for (const [id, point] of state["points"] as Map<string, any>) {
      if (!images.has(id) && guests.has(point.of)) images.set(id, guests.get(point.of)!.agent.image());
    }
    last = now;
  }
  const ticker = setInterval(tick, 2);

  /** The four originals, made through the SDK. */
  async function originals(): Promise<Record<string, string>> {
    const client = await connect(access);
    const network = await client.network.create({ name: "lan", range: "10.1.0.0/24" });
    const ids: Record<string, string> = {};
    for (const [n, name] of members.entries()) {
      const image = await client.image.oci(await client.disk.fromImage("alpine:3"));
      const data = n === 0 ? [client.machine.device.block({ name: "data", disk: await client.disk.create({ size: 1 << 30 }), mountAt: "/data" })] : [];
      const made = await client.machine.create({ from: image, name, labels: { app: "shop" }, devices: [...data, client.machine.device.net({ name: "eth0", network, ip: `10.1.0.${11 + n}`, names: [name] })] });
      // The fake knows no such service at creation.
      fake.state["machines"].get(made.id).inside.services = [{ service: "parallax-agent", config: null }];
      ids[name] = made.id;
    }
    await client.close();
    return ids;
  }

  const count = () => Object.fromEntries(["networks", "disks", "machines", "points"].map((k) => [k, fake.state[k].size as number]));
  return {
    fake, guests, originals, count,
    phase: (id: string) => fake.state["machines"].get(id)?.phase as string | undefined,
    async close() { clearInterval(ticker); await fake.close(); },
  };
}
