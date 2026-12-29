// The simulated agent against the real service binary, so that the simulation does not drift. Without capabilities the worker
// ends right after Arm, so only what needs no running worker can be compared.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once as happened } from "node:events";
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { connect } from "node:http2";
import type { ClientHttp2Session } from "node:http2";
import { createConnection } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { AgentError, BEHAVIOUR, SimAgent } from "../fake/agent.ts";
import { once } from "../fake/support.ts";

const BINARY = process.env["PARALLAX_AGENT_BINARY"] ?? "parallax-agent";
const address = networkInterfaces()["eth0"]?.filter((i) => i.family === "IPv4").map((i) => i.address) ?? [];
const own = address.length === 1 && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(address[0]!) ? address[0]! : undefined;
// With CAP_NET_ADMIN (bit 12) a worker would really close a gate on this machine.
const capable = existsSync("/proc/self/status") && (BigInt(`0x${readFileSync("/proc/self/status", "utf8").match(/^CapEff:\s+([0-9a-f]+)/m)![1]}`) & (1n << 12n)) !== 0n;
const skip = once.skip || (!existsSync(BINARY) && `no agent binary at ${BINARY}`) || (capable && "this account has CAP_NET_ADMIN: the real worker is not started");
if (typeof skip === "string") console.log(`contract test skipped: ${skip}`);

interface Answer { readonly code: number; readonly body?: Record<string, unknown> }
let directory: string;
let child: ReturnType<typeof spawn> | undefined;
let client: ClientHttp2Session;
let sim: SimAgent;

const frame = (bytes: Uint8Array) => { const head = Buffer.alloc(5); head.writeUInt32BE(bytes.length, 1); return Buffer.concat([head, bytes]); };
async function call(path: string, bytes: Uint8Array): Promise<{ code: number; payload: Buffer }> {
  const stream = client.request({ ":method": "POST", ":path": path, "content-type": "application/grpc", te: "trailers" });
  let code: number | undefined;
  const status = (fields: Record<string, unknown>) => { if (fields["grpc-status"] !== undefined) code = Number(fields["grpc-status"]); };
  stream.on("response", status).on("trailers", status);
  stream.end(frame(bytes));
  const parts: Buffer[] = [];
  for await (const part of stream) parts.push(part as Buffer);
  return { code: code!, payload: Buffer.concat(parts).subarray(5) };
}
const encode = (body: unknown) => (body instanceof Uint8Array ? body : Buffer.from(typeof body === "string" ? body : JSON.stringify(body)));
const real = async (method: string, body: unknown): Promise<Answer> => {
  const { code, payload } = await call(`/parallax.agent.v1.Agent/${method}`, encode(body));
  return code === 0 ? { code, body: JSON.parse(payload.toString()) as Record<string, unknown> } : { code };
};
const CODES = { invalid_argument: 3, not_found: 5, already_exists: 6, failed_precondition: 9 };
const simulated = (method: string, body: unknown): Answer => {
  try {
    return { code: 0, body: JSON.parse(new TextDecoder().decode(sim.handle(method, encode(body)))) as Record<string, unknown> };
  } catch (error) {
    if (!(error instanceof AgentError)) throw error;
    return { code: CODES[error.code] };
  }
};
/** The words of an error differ; whether there is one does not. */
const plain = (a: Answer) => (a.body ? { ...a, body: { ...a.body, error: a.body["error"] === null ? null : "some error" } } : a);
async function same(what: string, method: string, body: unknown, code?: number): Promise<Answer> {
  const theirs = await real(method, body);
  const ours = simulated(method, body);
  assert.deepEqual(plain(ours), plain(theirs), `${what}: simulated and real differ`);
  if (code !== undefined) assert.equal(theirs.code, code, what);
  return theirs;
}

before(async () => {
  if (skip) return;
  directory = mkdtempSync(join(tmpdir(), `parallax-contract-${process.pid}-`));
  // The evidence is only read.
  const binary = join(directory, "parallax-agent");
  copyFileSync(BINARY, binary);
  chmodSync(binary, 0o700);
  const socket = join(directory, "s");
  child = spawn(binary, ["service", join(directory, "state"), socket], { stdio: "ignore" });
  for (let n = 0; ; n++) {
    try { statSync(socket); break; } catch (error) { if (n > 200) throw error; await sleep(20); }
  }
  client = connect("http://localhost", { createConnection: () => createConnection(socket) });
  let start = performance.now();
  sim = new SimAgent(null, { clock: () => performance.now() - start, address: () => own ?? "" }, [], { ...BEHAVIOUR, startFails: true });
});
after(async () => {
  if (!child) return;
  client.destroy();
  const ended = happened(child, "exit");
  child.kill("SIGTERM");
  await ended;
  rmSync(directory, { recursive: true, force: true });
});

const other = ["10.250.2.1", "10.250.2.2", "10.250.2.3"];
const plan = (generation: string, old = own, extra: object = {}) =>
  ({ version: 1, generation, self: "original", members: [{ name: "original", old, new: other[0] }, { name: "peer", old: other[1], new: other[2] }], ...extra });

test("idle, unknown generations and refused requests are answered alike", { skip }, async () => {
  await same("status before Configure", "Status", {}, 0);
  await same("status of an unknown generation", "Status", { generation: "nope" }, 5);
  await same("release of an unknown generation", "Release", { generation: "nope" }, 5);
  for (const [what, method, body] of [
    ["not JSON", "Status", "{"], ["unknown field", "Status", { other: 1 }], ["release without a generation", "Release", {}],
    ["a generation that is a directory", "Status", { generation: ".." }], ["a generation with a slash", "Release", { generation: "a/b" }],
  ] as const) await same(what, method, body, 3);
  const members = plan("g", "10.0.0.1").members;
  for (const [what, body] of [
    ["not JSON", "nonsense"], ["unknown field", plan("g", "10.0.0.1", { extra: 1 })], ["version 2", plan("g", "10.0.0.1", { version: 2 })],
    ["one member", plan("g", "10.0.0.1", { members: [members[0]] })], ["the same address twice", plan("g", other[0])],
    ["a public address", plan("g", "8.8.8.8")], ["self is nobody", plan("g", "10.0.0.1", { self: "x" })], ["gate 0", plan("g", "10.0.0.1", { max_gate_seconds: 0 })],
    ["gate 301", plan("g", "10.0.0.1", { max_gate_seconds: 301 })], ["a bad generation", plan("a b", "10.0.0.1")],
  ] as const) await same(what, "Arm", body, 3);
  await same("Arm before Configure", "Arm", plan("early", own ?? "10.0.0.1"), 9);
});

test("Configure, the address check, byte-identical repetition, conflicts and Release", { skip: skip || (!own && "eth0 has not one private address: Arm is not compared") }, async () => {
  // protobuf: config "null", machine "mch-test"
  const configured = await call("/virtax.init.Guest/Configure", Buffer.concat([Buffer.from([0x0a, 4]), Buffer.from("null"), Buffer.from([0x12, 8]), Buffer.from("mch-test")]));
  assert.equal(configured.code, 0);
  sim.configured = "mch-test";
  await same("status once configured", "Status", {}, 0);
  await same("Arm with another old address", "Arm", plan("elsewhere", "10.9.9.9"), 9);

  const bytes = encode(plan("one"));
  assert.equal((await real("Arm", bytes)).code, simulated("Arm", bytes).code);
  for (let n = 0; (await real("Status", { generation: "one" })).body!["worker"] === "running"; n++) {
    assert.ok(n < 200, "the worker ends");
    await sleep(20);
  }
  const ended = await same("a worker without capabilities", "Status", { generation: "one" }, 0);
  assert.equal(ended.body!["exit_code"], 1);
  assert.equal(ended.body!["status"], null);
  await same("the latest generation", "Status", {}, 0);
  await same("the same bytes again", "Arm", bytes, 0);
  await same("the same plan in other bytes", "Arm", JSON.stringify(plan("one"), null, 1), 6);
  await same("a changed plan", "Arm", plan("one", own, { max_gate_seconds: 60 }), 6);
  await same("release after the worker ended", "Release", { generation: "one" }, 0);

  // A Virtax hook "after start from point" marks a restored guest.
  assert.equal((await call("/virtax.init.Guest/Hook", Buffer.from([0x08, 0x01]))).code, 0);
  sim.restored = true;
  await same("status of a restored guest", "Status", {}, 0);
  await same("Arm in a restored guest", "Arm", plan("two"), 9);
  await same("Release in a restored guest", "Release", { generation: "one" }, 9);
});
