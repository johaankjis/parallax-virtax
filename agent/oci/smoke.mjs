// Run from an unprivileged Linux account against a built service binary.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { connect } from "node:http2";
import { createConnection } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const directory = await mkdtemp(join(tmpdir(), "parallax-oci-smoke-"));
const path = join(directory, "guest.sock");
const child = spawn(resolve(process.argv[2]), ["service", join(directory, "state"), path], {
  stdio: "inherit",
});
const ended = once(child, "exit");
let client;

async function waitFor(check) {
  for (let n = 0; n < 100; n++) {
    const value = await check();
    if (value) return value;
    await sleep(30);
  }
  throw new Error("timed out waiting for service state");
}

function frame(bytes) {
  const header = Buffer.alloc(5);
  header.writeUInt32BE(bytes.length, 1);
  return Buffer.concat([header, bytes]);
}

async function rpc(method, data, protobuf = false) {
  const stream = client.request({
    ":method": "POST",
    ":path": method,
    "content-type": "application/grpc",
    te: "trailers",
  });
  let trailers;
  stream.on("trailers", (fields) => { trailers = fields; });
  stream.end(frame(protobuf ? data : Buffer.from(JSON.stringify(data))));
  const parts = [];
  for await (const part of stream) parts.push(part);
  assert.equal(trailers?.["grpc-status"], "0", JSON.stringify(trailers));
  const response = Buffer.concat(parts);
  assert.equal(response[0], 0);
  assert.equal(response.readUInt32BE(1), response.length - 5);
  return protobuf ? response.subarray(5) : JSON.parse(response.subarray(5));
}

try {
  const socket = await waitFor(() => stat(path).catch(() => null));
  assert.equal(socket.mode & 0o777, 0o700); // Unix bind under umask 077.
  client = connect("http://localhost", { createConnection: () => createConnection(path) });
  const prefix = "/parallax.agent.v1.Agent";
  assert.equal((await rpc(prefix + "/Status", {})).configured, false);
  const configure = Buffer.concat([
    Buffer.from([0x0a, 4]), Buffer.from("null"),
    Buffer.from([0x12, 8]), Buffer.from("mch-test"),
  ]);
  assert.deepEqual(await rpc("/virtax.init.Guest/Configure", configure, true), Buffer.from([8, 1]));
  assert.equal((await rpc(prefix + "/Status", {})).configured_machine, "mch-test");

  const oldAddress = networkInterfaces().eth0?.filter((iface) => iface.family === "IPv4");
  const privateAddress = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/;
  const effective = BigInt("0x" + (await readFile("/proc/self/status", "utf8")).match(/^CapEff:\s+([0-9a-f]+)/m)[1]);
  if ((effective & (1n << 12n)) === 0n && oldAddress?.length === 1 && privateAddress.test(oldAddress[0].address)) {
    const old = oldAddress[0].address;
    const other = ["10.250.2.1", "10.250.2.2", "10.250.2.3", "10.250.2.4"].filter((ip) => ip !== old);
    const plan = {
      version: 1, generation: "smoke", self: "original",
      members: [
        { name: "original", old, new: other[0] },
        { name: "peer", old: other[1], new: other[2] },
      ],
    };
    await rpc(prefix + "/Arm", plan);
    const failed = await waitFor(async () => {
      const current = await rpc(prefix + "/Status", { generation: plan.generation });
      return current.worker === "exited" && current;
    });
    assert.equal(failed.exit_code, 1);
    assert.match(failed.error, /CAP_NET_ADMIN/);
    assert.equal(failed.ready, false);
    console.log("Actual packaged worker reported the expected missing capability");
  }
  console.log("Packaged service Unix socket, protobuf Configure and raw Status passed");
} finally {
  client?.destroy();
  child.kill("SIGTERM");
  const [code] = await ended;
  await rm(directory, { recursive: true, force: true });
  assert.equal(code, 0);
}
