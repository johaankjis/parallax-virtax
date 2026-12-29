# Phase 2A — two guests, one inherited TCP connection

**Accepted on 2026-12-24** at commit 439fdefabcba196c3d0f3c4473fffed915fdee66. See
[the accepted live run](#accepted-live-run). Later sections keep the order in which
the work was done.

The accepted [Milestone 1 results](milestone-1-final-session.md) support guest-side
translation of ordinary connections. Keep the original addresses visible to inherited
sockets. Plan unique fork addresses and verify them before capture. Give each endpoint
its plan, arm both gates, pause all, capture all, wait for every point to be ready, then
resume all originals even on failure. Let each fork activate locally. Use a separate
private network with internet egress disabled. Require independent branch challenges
and a fresh connection by name before calling the fork healthy.

## Virtax 0.1.19 boundaries

* The operator registers an OCI service in `cluster.toml`. Init starts the executable
  under `/virtax/services/NAME` with PATH, the service directory as cwd and a final
  Unix socket path argument. It inherits the guest root filesystem. Init's spawn path
  has no explicit uid switch or capability grant. Confirm effective privileges and the
  actual load, attachment and address operations on each guest.
* A registered service serves gRPC `virtax.init.Guest`. Configure receives config JSON,
  machine and a started or config-changed reason. Hook receives before-capture,
  after-start-from-point or after-wake. Init allows five seconds per hook. The worker
  proceeds after ten seconds even on failure. A paused capture cannot depend on
  before-capture. Require explicit readiness outside hook delivery.
* The release's x86-64 6.18.66 configuration enables BPF syscall/JIT, NET_CLS_BPF,
  NET_ACT_BPF, ingress/egress, clsact, procfs and nftables. INET_DIAG is disabled
  and DEBUG_INFO_NONE is selected. The prototype uses legacy maps and no kernel BTF.
  The worker kernel and T3 kernel are separate from this guest kernel.

Sources at release commit `bf8e61e` follow. [Service documentation](https://docs.virtax.dev/setup/services)
· [Guest RPC](https://github.com/boxd-sh/virtax/blob/bf8e61e60e770c839b10fc7e5bd153cf838e2e04/guest/init/proto/virtax/init/guest.proto)
· [Init service launcher](https://github.com/boxd-sh/virtax/blob/bf8e61e60e770c839b10fc7e5bd153cf838e2e04/guest/init/src/services.rs)
· [Guest configuration](https://github.com/boxd-sh/virtax/blob/bf8e61e60e770c839b10fc7e5bd153cf838e2e04/guest/linux/configs/6.18.66/x86-64.config)
· [Address changes](https://github.com/boxd-sh/virtax/blob/bf8e61e60e770c839b10fc7e5bd153cf838e2e04/guest/init/src/nets/mod.rs)

## Prototype boundary and failure handling

Phase 2A uses a standalone static Rust process uploaded through the existing guest
filesystem API. Its argument is the same six-field JSON file as the nft helper.
Service registration, gRPC packaging and general socket discovery are deferred.
The target is one disposable OCI guest per endpoint, eth0, untagged IPv4 TCP and
one established connection per pair. Never use it on a shared or production device.

1. Hold application traffic. Require four distinct private addresses, nonzero ports,
   original eth0 identity and exactly one ESTABLISHED tuple with a nonzero inode in
   /proc/net/tcp. Load the immutable 20-byte network-order plan and a separate
   gate word into fresh BPF arrays. Attach ingress and egress sched_cls programs via
   Aya TCX links. Both directions drop matching traffic until activation.
2. Poll eth0 every 10 ms. The original drops its links only on a post-capture release
   marker. The fork requires the planned new address on the same interface index.
   Recheck the socket inode, add the old /32 to lo using iproute2, verify both
   addresses, switch one shared mode word and read it back before reporting readiness.
3. Rewrite both IPs on the exact four-tuple in each direction. Leave ports and TCP
   sequence space intact. Use bpf_l3_csum_replace, bpf_l4_csum_replace with
   BPF_F_PSEUDO_HDR and bpf_skb_store_bytes with hash invalidation. Linux handles
   partial checksum seeds. Actual guest offload, GSO and kernel verifier acceptance
   require a live check. Native tests model complete checksums and partial seeds.
4. Different ports and peers pass unchanged. A new SYN with an identical tuple, or
   locally generated traffic using the reserved wire tuple, is ambiguous and dropped
   with a collision count. Fragments for the pair and malformed headers fail closed.
   Reserve the tuple for this single trial. Port reuse after closure needs a new run.
5. Check the inode, address and counters every 200 ms. A managed failure after arming
   reports failure and retains gated links until teardown. A crash closes link FDs
   and can leave a loopback alias. Abort on missing liveness or evidence and destroy
   the disposable guests. Maps are per process, unpinned and released with the links.
   Never mix nft and TC translation for one flow. Retry nft on a fresh pair if needed.

## Build and offline tests

Use the [pinned inputs](../agent/toolchain.lock). Each line gives SHA-256, version
and official URL. Rust 1.88.0 includes GNU host std, musl target std, Cargo,
rustfmt and rust-lld. Debian bookworm supplies clang/LLVM/lld 14.0.6 and host
link dependencies. Cargo.lock pins the Rust crates, including Aya 0.13.1.
Verify downloads before use. The signed Rust channel manifest and individual
archives verified with key `108F66205EAEB0AAA8DD5E1C85AB96E6FA1BE5FE`.
Debian archives matched the Packages index covered by the signed bookworm
InRelease (12.15). SHA-256 of the metadata used here follows.

```text
431b7c5c0b9a511d8e31d29b378bbc74124e8521f14beb92d3a5a5f7e7e55449  channel-rust-1.88.0.toml
77737fa4b34f2693e982cc9ee35736816c35a7778fc2d326cc1bbf5b301fe1aa  InRelease
9e0b5aabb2465b3d2e7a7fe27f9913846277833f7a2826e7767acccff5b588c5  main/binary-amd64/Packages.xz
```

Run from the repository root with a working host C linker, clang-14, ld.lld and
the Rust tools on the process PATH. Use a private CARGO_HOME and CARGO_TARGET_DIR.
The build script compiles the BPF object for bpfel and embeds it into the agent.

```bash
set -eu
export PATH="$(rustc --print sysroot)/lib/rustlib/x86_64-unknown-linux-gnu/bin:$PATH"
export CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_LINKER=rust-lld
target=x86_64-unknown-linux-musl
cargo fetch --locked --manifest-path agent/Cargo.toml
cargo build --frozen --release --manifest-path agent/Cargo.toml --target "$target"
cargo test --frozen --manifest-path agent/Cargo.toml --target "$target"
python3 agent/tests/packets_test.py -v
python3 -m unittest discover -s tests/tcp -v
bash -n tests/tcp/live-final.sh
agent="${CARGO_TARGET_DIR:-$PWD/agent/target}/$target/release/parallax-agent"
sha256sum "$agent"
llvm-readelf-14 -ld "$agent"  # expect no INTERP or NEEDED
```

## First live comparison

The nft control passed with kernel socket identity, continuous TCP bytes,
independent branch challenges and a fresh connection by name. Both eBPF
guests passed kernel program loading and TCX attachment. Both forks logged
activation, then the first fork failed a combined process-name and error-log
check before release. The result was **INCONCLUSIVE**.

In Virtax 0.1.19, vx machine exec returns the status of its guest command.
The recorded status 1 was for a shell compound command. The pinned netshoot
image provides BusyBox 1.37.0 pgrep, not procps. It tests the pattern against
argv[0] first. The agent runs as /opt/parallax/parallax-agent, so the pattern
matches part of that path, -x rejects the partial match, and comm is never tried.
Running that BusyBox binary offline against a live process with a matching comm,
started by full path, returned 1. The same process passed procps pgrep -x. The old
check therefore failed for a healthy agent every time and says nothing about
the agent's state. Negating grep also treated a file-read error as success. The
runner exited before either fork's logs or counters were copied, so agent health
after activation is still unproven. The new check compares the recorded PID, start
time, executable and arguments, and does not use pgrep.
[BusyBox pgrep](https://github.com/mirror/busybox/blob/master/procps/pgrep.c) ·
[Exec implementation](https://github.com/boxd-sh/virtax/blob/bf8e61e60e770c839b10fc7e5bd153cf838e2e04/cli/src/inside.rs)

## Second live run and the ARP sender

The rerun of commit f304e66 was a **FAIL**. Both agents activated and stayed attached,
and the inherited sockets later carried translated traffic both ways without a new
handshake. The first acknowledgement came 51 s after release, against a limit of 45 s.
The egress counter stayed at zero through 16 retransmissions, then moved when the fresh
connection ran.

A restore clears eth0's neighbour table. Linux takes an ARP request's sender from the
queued packet if that address is local. The queued packet still has the old address,
which activation adds to lo. The egress classifier runs after neighbour resolution, so
it never sees the packet. The Virtax worker answers ARP only from the assigned
address and drops the rest as spoofed. nft rewrites the source before that step.
[Worker ARP rule](https://github.com/boxd-sh/virtax/blob/bf8e61e60e770c839b10fc7e5bd153cf838e2e04/worker/ebpf/src/arp.rs)

Before activation, and only in a fork whose eth0 has the planned address, the agent now
writes 2 to net.ipv4.conf.eth0.arp_announce. It reads the value back with that of "all",
of which Linux uses the larger, and requires an effective 2. It then adds the
loopback alias, verifies addresses, interface and socket, and opens the gate. Any
failure leaves the gate closed and adds no alias. The originals and the "all", "default"
and lo values are not changed. The classifiers and the nft helper are unchanged.

### Local kernel reproduction

agent/tests/kernel/run.sh boots an emulated VM without root or KVM. It runs the actual
agent binaries, TCP fixture, captures and checkers between two network namespaces on
Alpine's 6.18.71 kernel (the guests run 6.18.66). A stand-in for the worker applies the
rule above. The address change is modelled in place. Capture, fork, checksum offload
and Virtax itself are not covered.

| Agent | ARP before a fresh connection | Inherited connection |
|---|---|---|
| f304e66 build | 44 requests from the old address, none answered | Stalled for the full 45 s, resumed after the fresh connection |
| This build | One request per guest from the new address, answered | 20 further messages within 2.1 s of release |
| This build, "all" set to 3 | Not reached | Activation refused, gate closed, no messages |

Inputs: Debian qemu-system-x86 1:7.2+dfsg-7+deb12u18+b3 (SHA-256 faf17e2c...8db6fe15),
Alpine linux-virt 6.18.71-r0 (56811235...1f80544e) and the netshoot v0.17 amd64
manifest sha256:9f20578f...bc252e16, unpacked as described in run.sh.

**The reference agent can end the scenario.** The scenario also runs the agent from before the ARP fix, and
one Phase 2B.2 regression run stopped there with exit status 1 from the fresh connection. Eight repeats of that
part reproduced it once, with `[Errno 113] Host is unreachable`. The old agent asks for the gateway with the
old address, which the gateway does not answer. In seven repeats a request with the new
address followed after six unanswered ones, and connect() succeeded after about 6.7 seconds. In the
eighth all eight requests used the old address, and connect() failed. This is the defect the
fix removes, seen through the reference. The accepted agent was not involved. If the scenario stops in the "before" trial with that error, keep the log and run it
again; a failure in an "after" trial is a real failure.

### What the next live run adds

* ARP is captured in each guest from before the capture, in its own file.
* Snapshots include routes, the default gateway, the neighbour table and arp_announce.
* The "inherited" snapshot is saved after the 45 s window and before the fresh
  connection. arp.py counts nothing later, so that connection cannot mask a stall.
* After all other observations each fork sends one ARP request from each address. Whether
  the worker answers is recorded as arp-contrast and does not affect the result.
* arp.py exits 0 if the new address was the sender, was answered, and inherited traffic
  followed. It exits 1 if the old address was used or if the gateway resolved and
  traffic still did not leave, and 2 without enough evidence. PASS needs 0.

## Accepted live run

Commit 439fdef, runner SHA-256 e4815ea5...7aa3df, agent SHA-256
c955ce78a799bcbfeb0d77531eb8fe8bbda92a04e0c745a9d35717dc968b9b8d. Virtax 0.1.19, guest
kernel 6.18.66. The run and its cleanup took 104 s. Result: **PASS**, every check zero.

| Check | Observed |
|---|---|
| Recovery after release | First inherited message acknowledged after 46 ms (limit 45 s, previous run 51 s) |
| Socket identity | Same inode and tuple in the original and the fork |
| Byte continuity | Client 2955 to 8235 bytes and server 5615 to 16003 bytes without a gap; 1 retransmission in the fork |
| Handshake, reset, reconnect | None on the inherited tuple in either fork's capture |
| Translation | Client fork 68 received, 135 sent; server fork 135 received, 68 sent |
| Gated, collisions, errors | 0 in both forks |
| Branches | Separate challenges carried by the original and the fork |
| Fresh connection by name | Connected and acknowledged |
| Originals | Resumed, gates released, control passed, arp_announce still 0 |
| Cleanup | No machine, disk, point or network left over; Milestone 0 records unchanged |

**Root cause of the stall.** After a restore the fork must resolve its gateway again.
Linux took the ARP sender from the queued packet, which still had the old address, and
the worker does not answer that address. **Correction.** The agent sets an effective
arp_announce of 2 on the fork's eth0 before activation. In this run each fork sent one
request from its new address, was answered in under 1 ms, and inherited traffic left
next, all before the fresh connection. In a direct comparison at the end the worker
answered both forks' new addresses and neither old one.

Evidence: ~/parallax-evidence/phase2a.exLd3H8Z/m1-final-20261224T181155Z. SHA-256 of each
session's MANIFEST.sha256, all of which still verify:

```text
5fb22fe8f03d3d53258b467a0f42fdbc26dc0385fd2fea0e0212c42458e9e759  m1-20261224T162441Z
8c1dc2dc07a8d320c19f329f61ae385d5293a04f091e14531fa53d7d6aee17b0  m1-final-20261224T165440Z
c330356fe2519546efee8c0334a4201d409a40d2421ffc9959f96d23a08f121c  phase2a.c8gYuekz (nft PASS, eBPF INCONCLUSIVE)
8294682ae9d1fd83f9c0b70adc27a48ef37db2c1166403875f33ce29bceb12d3  phase2a.jrYvedcP (FAIL, 51 s stall)
8c7eb940e6c4a4c015c9e1d73903cd47bb69ba9d468cf4191810ea5f745ad330  phase2a.exLd3H8Z (PASS, accepted)
```

**Limitations.** One successful live run of the corrected agent does not show
repeatability. Traffic was held before the capture, so unacknowledged data is untested
with eBPF (the nft helper covered it in Milestone 1). It covers one known connection
between two guests, on one worker with nested virtualization. The agent is started by
hand and is not a registered Virtax service.

## Live procedure used

The two-guest test verified the classifier and its attachments before capture. It held traffic at both ends, paused and captured the pair, resumed the originals, and started both forks. The checks compared process identity, classifier links, routes and program counters before allowing traffic in the fork. Each branch then received a separate challenge. The judge checked the inherited connection before opening a fresh one by name. Cleanup reconciled the inventory with its pre-run state.

The classifier link checks used the [Linux 6.18 TCX fdinfo](https://github.com/torvalds/linux/blob/v6.18/kernel/bpf/tcx.c) and [BPF UAPI](https://github.com/torvalds/linux/blob/v6.18/include/uapi/linux/bpf.h).

**PASS** requires a healthy source pair, inherited processes and links on the
forks, translated traffic in both directions, zero classifier errors and
collisions, uninterrupted TCP proof and a fresh connection by name.
**FAIL** requires valid evidence of a reconnect, reset, sequence break or other
incorrect behavior. **INCONCLUSIVE** covers load or attachment failure, missing
evidence, broken controls and aborts before release.

Milestone 2 separately tested 20 consecutive four-machine PostgreSQL forks under nested virtualization. See the [results and limitations](milestone-2.md).
