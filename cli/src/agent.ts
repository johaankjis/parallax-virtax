/** The guest agent's three requests, and what its answers mean. */
import { AGENT_RPC, type GroupConfig, type GroupMember, type GuestServiceStatus } from "../../agent/interface.ts";
import { CloudError, type Call, type Cloud } from "./types.ts";

const encoder = new TextEncoder(), decoder = new TextDecoder("utf-8", { fatal: true });

export function armBytes(generation: string, self: string, members: readonly GroupMember[], watchdog: number): Uint8Array {
  const config: GroupConfig = { version: 1, generation, self, members: members.map((m) => ({ ...m })), max_gate_seconds: watchdog };
  return encoder.encode(JSON.stringify(config));
}

const WORKERS = ["idle", "running", "exited", "interrupted"];
const PHASES = ["armed", "released", "expired", "active", "failed"];

function decoded(bytes: Uint8Array): GuestServiceStatus {
  try {
    const view = JSON.parse(decoder.decode(bytes)) as GuestServiceStatus;
    const status = view.status;
    if (view.version === 1 && WORKERS.includes(view.worker) && typeof view.ready === "boolean" &&
      (status === null || (status.version === 1 && PHASES.includes(status.phase) && Array.isArray(status.flows) && typeof status.sequence === "number"))) return view;
  } catch { /* below */ }
  throw new CloudError("unknown", "bad-answer", "the agent's answer cannot be read");
}

export const arm = async (cloud: Cloud, machine: string, bytes: Uint8Array, call: Call): Promise<GuestServiceStatus> =>
  decoded(await cloud.agent(machine, AGENT_RPC.arm, bytes, call));

export const status = async (cloud: Cloud, machine: string, generation: string | undefined, call: Call): Promise<GuestServiceStatus> =>
  decoded(await cloud.agent(machine, AGENT_RPC.status, encoder.encode(JSON.stringify(generation === undefined ? {} : { generation })), call));

export const release = async (cloud: Cloud, machine: string, generation: string, call: Call): Promise<GuestServiceStatus> =>
  decoded(await cloud.agent(machine, AGENT_RPC.release, encoder.encode(JSON.stringify({ generation })), call));

/** Its programs run and its gate is shut, so a capture now is good. */
export const armed = (view: GuestServiceStatus, generation: string, address: string): boolean =>
  view.worker === "running" && view.generation === generation && view.status?.generation === generation &&
  view.status.phase === "armed" && view.status.gate === "closed" && view.status.address === address;

/** As it should be after Release: nothing expired and nothing failed. */
export const released = (view: GuestServiceStatus, generation: string): boolean =>
  view.worker === "exited" && view.exit_code === 0 && view.generation === generation && view.status?.phase === "released" && view.status.gate === "removed";

/** No gate is held, however that came about. A worker that is gone cannot hold one: the kernel removes it with the process. */
export const harmless = (view: GuestServiceStatus): boolean => view.worker !== "running";

/** The worker has ended or failed, so waiting for it is of no use. */
export const over = (view: GuestServiceStatus): boolean =>
  view.worker === "exited" || view.worker === "interrupted" || view.status?.phase === "failed" || view.status?.phase === "expired" || view.status?.phase === "released";

export const active = (view: GuestServiceStatus, generation: string, address: string): boolean =>
  view.worker === "running" && view.ready && view.restore_hook_seen && view.generation === generation && view.status?.generation === generation &&
  view.status.phase === "active" && view.status.ready && view.status.gate === "open" && view.status.address === address;

export const describe = (view: GuestServiceStatus): string =>
  `worker ${view.worker}, phase ${view.status?.phase ?? "none"}, gate ${view.status?.gate ?? "none"}` + (view.error ? `: ${view.error}` : "");

export type Comparison = { readonly opening: Record<string, Record<string, number>> } | { readonly wrong: string } | { readonly connections: Record<string, number> };

/** What the armed members say of their connections, taken together. An agent sees one end only. */
export function compare(views: Readonly<Record<string, GuestServiceStatus>>): Comparison {
  const opening: Record<string, Record<string, number>> = {}, connections: Record<string, number> = {};
  const ends = new Set<string>(), pairs: [string, string][] = [];
  for (const [name, view] of Object.entries(views)) {
    const { flows, skipped } = view.status!;
    const states = Object.entries(skipped.not_established).filter(([state, count]) => (state === "SYN_SENT" || state === "SYN_RECV") && count > 0);
    if (states.length > 0) opening[name] = Object.fromEntries(states);
    connections[name] = flows.length;
    for (const f of flows) {
      ends.add(`${name}:${f.local_port}-${f.peer}:${f.peer_port}`);
      pairs.push([`${f.peer}:${f.peer_port}-${name}:${f.local_port}`, `${name}:${f.local_port} to ${f.peer}:${f.peer_port}`]);
    }
  }
  if (Object.keys(opening).length > 0) return { opening };
  const lone = pairs.filter(([other]) => !ends.has(other)).map(([, shown]) => shown);
  return lone.length > 0 ? { wrong: `only one end lists ${lone.join(", ")}` } : { connections };
}
