# Phase 2B.2 — Virtax guest service

The service wraps the Phase 2B.1 group agent. The standalone `group DIRECTORY`,
single-flow proof and nft fallback remain available. The registered service
selects a small route-netlink backend for the old address on loopback, allowing
a guest without iproute2 to activate. Flow discovery, filtering, checksums,
ARP correction, TCP retransmission behavior and gating use the accepted agent.

## Virtax 0.1.19 contract

Init starts the executable from the unpacked service image, appends its Unix
socket path as the final argument, and keeps the guest root filesystem as the
runtime root. For the image's entrypoint the result is
`parallax-agent service /run/parallax-agent /run/virtax/services/parallax-agent.sock`.
Run as the guest's privileged service user. The worker must have CAP_NET_ADMIN
and CAP_BPF or CAP_SYS_ADMIN and writable ARP and TCP port reservation settings.

The listener is owner-only. `virtax.init.Guest/Configure` and
`virtax.init.Guest/Hook` use Virtax's protobuf field numbers and reason and
moment values. Configure accepts `null` or `{}` and records the last reported
machine ID. Every valid hook is acknowledged promptly. After-start-from-point
marks the service as restored and blocks original-only operations. Activation
continues to use the underlying agent's planned address check. A restored
service may retain the original's Configure metadata because Virtax can adopt
the captured process with its configuration already applied. Use the
coordinator's control-plane machine ID as the authority for branch identity.
[Guest services](https://docs.virtax.dev/setup/services) ·
[0.1.19 RPC](https://github.com/boxd-sh/virtax/blob/bf8e61e60e770c839b10fc7e5bd153cf838e2e04/guest/init/proto/virtax/init/guest.proto) ·
[0.1.19 service launch, adoption and message forwarding](https://github.com/boxd-sh/virtax/blob/bf8e61e60e770c839b10fc7e5bd153cf838e2e04/guest/init/src/services.rs)

Checked against the 0.1.19 source and earlier live evidence before the live test:

* A fork's service is the captured process, adopted with its configuration. Init does not call Configure
  again, so `configured_machine` stays the original's ID there.
* A hook has 5 seconds in the guest and 10 in the worker. A late or failed answer is logged and the machine goes on.
  The worker shows a fork as running only once the hook was answered or its wait for that ended. The guest
  already runs before that. Release in that interval is refused because the address is not the original's.
* The watchdog does not count the time between capture and restore: Virtax restores the guest's clock at its saved
  value, and the monotonic clock in the eight guest records of Milestone 1 and Phase 2A left out 1.6 to 3.1 seconds
  of wall time. The new address is also checked before the watchdog. Longer gaps have not been measured.
* Only `null` and `{}` are accepted as configuration. Create machines with `--service parallax-agent` alone.

Seen live on 2026-12-25, once with two guests: the service's capabilities suffice, a fork adopts the service with its armed worker,
and the hook arrives. See [the live validation](phase-2b2-live.md).

## Coordinator RPC

Use the service named `parallax-agent` on the intended machine. Every method
takes one UTF-8 JSON message and returns one UTF-8 JSON message. Close the
request stream after the message. Virtax 0.1.19 forwards a raw gRPC stream;
the TypeScript SDK's `service(...).unary(path, bytes)` sends one message and
reads the answer. The service caps each request at 32 KiB and gives the
request stream two seconds to finish. The response can contain the full flow
list. [Types and paths](../agent/interface.ts)

| Method under `/parallax.agent.v1.Agent/` | Request | Effect |
|---|---|---|
| `Arm` | `GroupConfig` | Validates the plan and current original address, then starts a worker. Poll Status until armed. An identical byte-for-byte retry returns the existing generation's status. A changed plan or a live competing generation is rejected. |
| `Status` | `{ "generation": "…"}` or `{}` | Returns the selected generation or the latest service state. An empty service has worker `idle`. |
| `Release` | `{ "generation": "…"}` | Requests that the original release only that generation. The marker is idempotent. An active or identified restored guest is rejected. |

```ts
const agent = client.machine.service(machine.id, GUEST_SERVICE);
const input = new TextEncoder().encode(JSON.stringify({ generation }));
const output = await agent.unary(AGENT_RPC.status, input);
const status: GuestServiceStatus = JSON.parse(new TextDecoder().decode(output));
```

1. Wait for `configured`. Choose distinct private source and fork addresses
   ahead of capture. Arm every original with a new group generation and the
   same member map. Keep the exact serialized bytes for RPC retry.
2. Require `worker=running`, a matching generation with phase `armed`,
   a closed gate and the expected original address. Check both ends list
   every inherited tuple and neither end reports an opening handshake.
   Hold within the configured watchdog budget.
3. Pause all, capture all, wait for the points, then resume all. Send Release
   to the original IDs on success and abort. Confirm the original phase is
   `released` with gate `removed` and an exit code of zero. If a watchdog
   expired before capture completed, discard that capture. Release during
   startup can cancel that generation before the worker arms.
4. Restore on the assigned addresses with internet egress disabled. For
   readiness require `worker=running`, envelope `ready=true`, active phase,
   expected generation and fork address, and advancing agent sequence across
   polls. Use coordinator deadlines and an application probe before returning
   success. The hook is an acknowledgement and can arrive before activation.

The envelope carries the last worker status and independently reports exit
code, signal or interruption. A stale status alone provides no readiness.
The service holds a state-directory lock and a single worker handle. Release
and watchdog expiry end a generation while the listener stays available. A
service restart can report an interrupted generation from disk and never
replays it. The child has a Linux parent-death signal so a service crash
drops its classifier references and releases a closed original gate. Crash
recovery for an active fork is destructive at the guest level. Discard the
fork because detaching its links ends translation and can leave its
fork-local address and sysctls in place.

## Build and package offline

Use Rust and Cargo 1.88.0, clang/LLVM 14.0.6, musl std and the pinned host
linker from [the toolchain lock](../agent/toolchain.lock). Cargo.lock pins
the service dependencies. Populate the Cargo cache, then build offline.
OCI archives use Python 3.11 and zlib 1.2.13 for deterministic gzip bytes.

```bash
target=x86_64-unknown-linux-musl
agent/oci/build.sh /tmp/parallax-build /tmp/parallax-agent-phase-2b2.oci.tar
binary="/tmp/parallax-build/$target/release/parallax-agent"

cargo test --locked --offline --features guest-service \
  --manifest-path agent/Cargo.toml --target "$target"
python3 -m unittest discover -s agent/oci
node agent/oci/smoke.mjs "$binary"  # run as an unprivileged user
ONLY=group_scenario ARGS=--service-group agent/tests/kernel/run.sh WORKDIR "$binary"
```

The build script remaps source, cache and generated-code paths. The packager checks the static x86-64 ELF and emits an OCI image layout with
fixed metadata and a single executable. It prints the executable, OCI
manifest and archive digests. The kernel test uses the existing disposable
emulated guest kernel and exercises the packaged worker's route-netlink path
with no `ip` on PATH. The Unix-socket integration test drives the real gRPC
adapter with a controlled worker. Live testing must connect the adapter and
worker under Virtax capture, adoption and restore.

## Registry and registration requirements

Serve the OCI image from a registry the Virtax worker can reach and pin it by manifest digest. Plan the single-server reconfiguration for your cluster. Virtax 0.1.19 refused reconciliation while guests were running in the test environment. See the Virtax [services configuration](https://docs.virtax.dev/setup/services) and [single-server installer](https://docs.virtax.dev/setup/install/one-server).

Example entry for the operator's reviewed configuration, with the approved
registry and digest filled in at registration time.

```toml
[[cluster.guest_services]]
name = "parallax-agent"
image = "registry.example.com/parallax/agent@sha256:APPROVED_DIGEST"
command = ["/bin/parallax-agent", "service", "/run/parallax-agent"]
hooks = ["after-start-from-point"]
```

The [live validation report](phase-2b2-live.md) records the two-guest experiment, including the inconclusive first run and its limitations.
