/**
 * The group agent's configuration and status, version 1. Types only, for the future
 * coordinator. docs/agent-interface.md says how they are used.
 */

/** config.json. The same for every member of a generation, except `self`. */
export interface GroupConfig {
  version: 1;
  /** One arm-and-capture attempt. 1 to 64 of A-Z a-z 0-9 - _ . and never used twice. */
  generation: string;
  /** The `name` of the member this guest is. */
  self: string;
  /** 2 to 64. Names, and all old and new addresses together, are distinct. */
  members: GroupMember[];
  /** An original that is neither released nor restored opens its gate after this. 1 to 300, default 30.
   * Its connections survive that; tested with 12, 30 and 60 seconds. */
  max_gate_seconds?: number;
}

export interface GroupMember {
  name: string;
  /** Private IPv4 address at the capture. */
  old: string;
  /** Private IPv4 address of its fork, planned before the capture. */
  new: string;
}

/**
 * armed:    gate closed, connections discovered. The only phase in which to capture.
 * released: an original, after `release`. Programs detached, process ended.
 * expired:  as released, because nobody released it in time. Discard any capture.
 * active:   a fork, translating. `ready` is true in this phase only.
 * failed:   see `error`. An original has its gate removed; a fork keeps it closed.
 */
export type Phase = "armed" | "released" | "expired" | "active" | "failed";

/** status.json, replaced as a whole. In a fork the first one read is the original's `armed`. */
export interface AgentStatus {
  version: 1;
  generation: string;
  self: string;
  phase: Phase;
  ready: boolean;
  /** `open` with phase `failed` means that even closing the gate failed: remove the fork. */
  gate: "closed" | "open" | "removed";
  /** eth0's address now. A fork is ready when this is its new address and `ready` is true. */
  address: string | null;
  /** Increases with every report. An active agent reports every second. */
  sequence: number;
  /** Guest clock, seconds since 1970. */
  t: number;
  error: string | null;
  /** The inherited connections only. Fresh ones are counted, not listed. */
  flows: Flow[];
  skipped: Skipped;
  counters: Counters;
}

export interface Flow {
  /** The other member's name. */
  peer: string;
  local_port: number;
  peer_port: number;
  /** 0 while the application has not accepted the connection. */
  inode: number;
  /** `closed`: the socket is gone, and the tuple can be used by a fresh connection. */
  state: "inherited" | "closed";
  /** Translated packets. Read just before `counters`, whose totals can be slightly ahead. */
  rx: number;
  tx: number;
}

/** Connections that are not carried into the fork. */
export interface Skipped {
  /** With another member, but opening or closing: count by TCP state, such as SYN_SENT or TIME_WAIT. */
  not_established: Record<string, number>;
  /** Established with an address outside the group. */
  outside: number;
  /** Established from an address that is neither the member's old one nor loopback. */
  other_local: number;
}

/** Packets, except where the kernel merged segments. They only grow within one phase. */
export interface Counters {
  /** Translated on arrival, and on departure. */
  rx: number;
  tx: number;
  /** Held back by the closed gate. TCP sends them again, without giving the connection up. */
  gated: number;
  /** Dropped: a new connection on a tuple that an inherited one still uses. */
  collisions: number;
  /** Dropped by a failed kernel helper. Any makes the agent fail. */
  errors: number;
  /** Passed unchanged between new addresses. */
  fresh: number;
  /** Dropped: an original's address in a fork's traffic, without an inherited connection. */
  unplanned: number;
  /** Dropped: fragments and broken headers between members. */
  malformed: number;
}

export const GUEST_SERVICE = "parallax-agent";
export const AGENT_RPC = {
  arm: "/parallax.agent.v1.Agent/Arm",
  status: "/parallax.agent.v1.Agent/Status",
  release: "/parallax.agent.v1.Agent/Release",
} as const;

/** One UTF-8 JSON message per RPC. Arm takes GroupConfig. */
export interface GuestStatusRequest {
  /** Omit to read the latest generation or idle service state. */
  generation?: string;
}

export interface GuestReleaseRequest {
  generation: string;
}

/** Response from Arm, Status and Release. */
export interface GuestServiceStatus {
  version: 1;
  configured: boolean;
  /** The last Configure message. It may still name the original after a fork. */
  configured_machine: string | null;
  restore_hook_seen: boolean;
  generation: string | null;
  worker: "idle" | "running" | "exited" | "interrupted";
  /** Live worker, active generation and verified fork address. Observe heartbeat progress too. */
  ready: boolean;
  /** May contain the last report of a dead worker. Check worker and error first. */
  status: AgentStatus | null;
  exit_code: number | null;
  signal: number | null;
  error: string | null;
}
