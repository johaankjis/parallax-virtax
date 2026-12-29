#!/bin/bash
# Milestone 1, final live session. Usage: live-final.sh all | <phase> [run]
#   compare /absolute/path/to/parallax-agent    nft control, then tc eBPF
#   rerun /absolute/path/to/parallax-agent      tc eBPF only after the accepted nft control
#   all       preflight, setup, attempts, cleanup, within the time limits below
#   phases    preflight, setup, attempt RUN, judge RUN, remove-forks, cleanup
# RUN is ordinary-N (client held; translation applied before release) or inflight-N (one message
# sent and unacknowledged at the capture). Each run has its own connection, points and forks, and
# its own directory in the guests. Evidence goes to a new directory outside Git. Needs the SSH
# tunnel on 127.0.0.1:7400.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd); BASE=${M1_BASE:-$HOME/parallax-evidence}
source "$HERE/agent-diagnostics.sh"
PREVIOUS=$HOME/parallax-evidence/m1-20261224T162441Z
IMAGE=docker.io/nicolaka/netshoot:v0.17; BUILD=f4b34be023851dd2   # the 0.1.19 release's build id
M0="mch_00000000000000000001 mch_00000000000000000002"
LAST_ATTEMPT=540; LIMIT=900   # seconds: no attempt starts after the first; the second is reported
# Use a fresh private evidence root for either Phase 2A entry point.
if [[ "${1:-}" = compare || "${1:-}" = rerun ]]; then
  export P2_MODE=$1
  umask 077
  export P2_AGENT=${2:?absolute path to the static parallax-agent}
  [[ "$P2_AGENT" = /* && -x "$P2_AGENT" ]] || exit 2
  export M1_BASE
  M1_BASE=$(mktemp -d "$BASE/phase2a.XXXXXXXX")
  echo "Phase 2A evidence: $M1_BASE"
  exec bash "$0" all
fi
ebpf() { [[ -n "${P2_AGENT:-}" && "$name" = ordinary-2 ]]; }
export VIRTAX_API=127.0.0.1
phase=${1:?phase}; name=${2:-}; CODE=/opt/parallax; D=/opt/parallax/$name
VIRTAX_API_KEY=$(< ~/.config/parallax/virtax-api-key); export VIRTAX_API_KEY

if [ "$phase" = preflight ]; then
  RUN=$BASE/m1-final-$(date -u +%Y%m%dT%H%M%SZ); mkdir "$RUN"; ln -sfn "$RUN" "$BASE/current-final"
  echo "START=$(date +%s)" > "$RUN/state"
elif [ "$phase" != all ]; then RUN=$(readlink -f "$BASE/current-final"); fi
if [ "$phase" != all ]; then source "$RUN/state"; R=$RUN/$name; fi
elapsed() { echo $(( $(date +%s) - START )); }
keep() { local v; for v; do printf '%s=%q\n' "$v" "${!v:-}" >> "$RUN/state"; done; }
stop() { echo "STOP: $*"; exit 2; }
vx() {
  local rc=0 t0=$EPOCHREALTIME line seconds=${VX_TIMEOUT:-90} remaining deadline=600
  if [ -n "${P2_AGENT:-}" ]; then
    case "$phase" in
      recover-originals|remove-forks) deadline=750 ;;
      cleanup) deadline=885 ;;
    esac
    if [ -n "${VX_RECOVERY:-}" ]; then deadline=750; fi
    if [ -n "${VX_DIAGNOSTICS:-}" ] && [ "$deadline" -gt 680 ]; then deadline=680; fi
    remaining=$(( deadline - $(elapsed) ))
    if [ "$remaining" -le 0 ]; then
      printf 'Phase 2A deadline for %s reached before vx %s\n' "$phase" "$1" >&2
      return 124
    fi
    if [ "$remaining" -lt "$seconds" ]; then seconds=$remaining; fi
  fi
  timeout --kill-after=2 "$seconds" vx "$@" 2> >(grep -v 'weak version' >> "$RUN/vx-stderr.log") || rc=$?
  printf -v line ' %q' "$@"
  printf '%(%FT%TZ)T vx%s # rc=%s %sms\n' -1 "$line" "$rc"     $(( (${EPOCHREALTIME/./} - ${t0/./}) / 1000 )) >> "$RUN/commands.log"
  return $rc
}
field() { python3 -c 'import json,sys; print(json.load(sys.stdin)[sys.argv[1]])' "$1"; }
address() { vx machine get "$1" --json | python3 -c 'import json,sys
print(next(d["address"] for d in json.load(sys.stdin)["shape"]["devices"] if d["name"] == "eth0"))'; }
boot_of() { vx point get "$1" --json | python3 -c 'import json,sys
print(next(d["disk"] for d in json.load(sys.stdin)["disks"] if d["name"] == "boot"))'; }
guest() { local m=$1; shift; vx machine exec "$m" --no-terminal --timeout 60s -- sh -c "$*" < /dev/null; }
background() { guest "$1" "setsid nohup $2 > $D/$3 2>&1 < /dev/null &"; }
fetch() { vx machine fs read "$1" "$D/$2" --output "$3" > /dev/null; }
until_guest() {  # MACHINE SECONDS TEST; polls inside the guest, so the tunnel adds no delay
  guest "$1" "i=0; until $3; do i=\$((i+1)); [ \$i -lt $(( $2 * 20 )) ] || exit 1; sleep 0.05; done"; }
collect() {  # BRANCH WHEN; the client first, so that the server's log covers it
  local c=$A s=$B; [ "$1" = original ] || { c=$FA; s=$FB; }
  fetch "$c" client.jsonl "$R/$1/client-$2.jsonl"; fetch "$s" server.jsonl "$R/$1/server-$2.jsonl"; }
nonce() { python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))[sys.argv[2]][sys.argv[3]])' "$R/challenges.json" "$1" "$2"; }
challenge() { guest "$1" "echo $(nonce "$2" "$3") > $D/next && mv $D/next $D/control/challenge"; }
stamp() { echo "$1 $EPOCHREALTIME" >> "$R/times.txt"; }

preflight() {
  [ -z "$(git -C "$HERE" status --porcelain -- .)" ] || [ -n "${M1_DRY:-}" ] || stop "tests/tcp differs from its commit"
  git -C "$HERE" rev-parse HEAD | tee "$RUN/source-commit.txt"
  (cd "$HERE" && sha256sum ./*.sh ./*.py) | tee "$RUN/source.sha256"
  mkdir "$RUN/source"; cp "$HERE"/*.sh "$HERE"/*.py "$RUN/source/"
  (cd "$PREVIOUS" && sha256sum --quiet -c MANIFEST.sha256) || stop "the previous evidence changed"
  sha256sum "$PREVIOUS/MANIFEST.sha256" | tee "$RUN/previous-manifest.txt"
  if [ -n "${P2_AGENT:-}" ]; then
    [ -z "$(git -C "$HERE" status --porcelain)" ] || stop "dirty comparison build"
    (cd "$HOME/parallax-evidence/m1-final-20261224T165440Z" && sha256sum --quiet -c MANIFEST.sha256) || stop "final evidence changed"
    if [ "${P2_MODE:-}" = rerun ]; then
      local previous_p2=$HOME/parallax-evidence/phase2a.c8gYuekz/m1-final-20261224T172354Z
      (cd "$previous_p2" && sha256sum --quiet -c MANIFEST.sha256) || stop "previous Phase 2A evidence changed"
      grep -q '^RESULT ordinary-1: PASS ' "$previous_p2/ordinary-1/verdict.txt" || stop "previous nft control unavailable"
      sha256sum "$previous_p2/MANIFEST.sha256" > "$RUN/nft-control-manifest.txt"
      local stalled=$HOME/parallax-evidence/phase2a.jrYvedcP/m1-final-20261224T174311Z
      (cd "$stalled" && sha256sum --quiet -c MANIFEST.sha256) || stop "the evidence of the stalled run changed"
      sha256sum "$stalled/MANIFEST.sha256" > "$RUN/stalled-run-manifest.txt"
    fi
    sha256sum "$P2_AGENT" > "$RUN/agent.sha256"
  fi
  vx cluster version --json | tee "$RUN/version.json"; echo; vx node list --json > "$RUN/nodes.json"
  vx node get worker-0 --json > "$RUN/worker.json"; vx cluster pool | tee "$RUN/pool-before.txt"
  for k in machine disk point network; do vx $k list --json > "$RUN/before-${k}s.json"; done
  for m in $M0; do vx machine get "$m" --json > "$RUN/m0-before-$m.json"; done
  python3 - "$RUN" $BUILD <<'EOF' || stop "preflight"
import json, sys
run, build = sys.argv[1:]
w = json.load(open(run + "/worker.json")); v = json.load(open(run + "/version.json"))
free, pool = w["memoryTotal"] - w["memoryInUse"], w["poolFree"]
print(f"worker {w['health']}/{w['membership']}, memory not in use {free/2**30:.1f} GiB, pool free {pool/2**30:.1f} GiB")
ok = {"build is 0.1.19": v["build"] == build and not v["differing"],
      "worker serves": (w["health"], w["membership"], w["placement"]) == ("alive", "serving", "included"),
      "4 GiB memory": free >= 4 * 2**30, "10 GiB pool": pool >= 10 * 2**30}
for what, good in ok.items(): print("ok  " if good else "FAIL", what)
sys.exit(not all(ok.values()))
EOF
}

setup() {
  local n v m f disk
  SRC_NET=$(vx network create --name m1f-source --tag m1f --json | field id); keep SRC_NET
  for n in a b; do
    disk=$(vx disk from-image "$IMAGE" --name "m1f-node-$n-boot" --tag m1f --json | field id)
    declare -g "DISK_$n=$disk"; keep DISK_$n
  done
  for n in a b; do v=DISK_$n; vx disk wait "${!v}"; done
  source_machine() { vx machine create "$1" --name "m1f-$2" --tag m1f --cpus 1 --memory 512M --net "eth0=$SRC_NET" \
    --known-as "eth0=$2" --egress eth0=none --wait --json -- sleep infinity | field id; }
  A=$(source_machine "$DISK_a" node-a); keep A; B=$(source_machine "$DISK_b" node-b); keep B
  A_IP=$(address "$A"); B_IP=$(address "$B"); keep A_IP B_IP
  for m in $A $B; do
    vx machine fs mkdir "$m" $CODE > /dev/null
    for f in tcp_proof translate packets; do vx machine fs write "$m" $CODE/$f.py --input "$HERE/$f.py" > /dev/null; done
    guest "$m" "set -e; id -u; uname -r; cat /proc/sys/net/ipv4/ip_forward; nft add table ip gate; nft delete table ip gate; echo GATE-OK" \
      | tee -a "$RUN/privileges.txt"
  done
}

resume_sources() { local bad=0; VX_RECOVERY=1 VX_TIMEOUT=12 vx machine resume "$A" --wait || bad=1; VX_RECOVERY=1 VX_TIMEOUT=12 vx machine resume "$B" --wait || bad=1
  [ $bad = 0 ] || echo "WARNING: a source did not resume"; return $bad; }

attempt() {
  local kind=${name%-*} octet=${name##*-} m n
  [ "$kind" = ordinary ] || octet=$(( octet + 10 ))
  mkdir -p "$R"/{original,fork,control}
  FA= FB= PA= PB= FORK_NET= ca= cb=; keep FA FB PA PB FORK_NET ca cb
  # --- a fresh, ordinary connection, on the network's own addresses
  for m in $A $B; do guest "$m" "pkill -f '[t]cp_proof.py|[t]ranslate.py'; pkill tcpdump; sleep 0.3
    nft delete table ip parallax 2>/dev/null; mkdir -p $D/control; ip -4 addr show lo"; done > "$R/clean.txt"
  [ "$(grep -c 'inet ' "$R/clean.txt")" = 2 ] || stop "a source has extra loopback addresses"
  # On "any", not eth0: a capture on one interface ends when a fork takes the interface down.
  for m in $A $B; do background "$m" "tcpdump -i any --immediate-mode -n -U -w $D/wire.pcap tcp port 9000" tcpdump.log
    if ebpf; then background "$m" "tcpdump -i any --immediate-mode -n -U -w $D/arp.pcap arp" arpdump.log; fi; done; sleep 1
  background "$B" "python3 $CODE/tcp_proof.py server --control $D/control" server.jsonl; sleep 0.5
  background "$A" "python3 $CODE/tcp_proof.py client $B_IP --control $D/control" client.jsonl
  until_guest "$A" 10 "[ \$(grep -c '\"event\":\"ack\"' $D/client.jsonl) -ge 30 ]" || stop "baseline has too few ACKs"
  fetch "$A" client.jsonl "$R/baseline.jsonl"
  PORT=$(head -1 "$R/baseline.jsonl" | python3 -c 'import json,sys; print(json.load(sys.stdin)["sock"]["local"][1])'); keep PORT
  # --- the forks' addresses are decided now, so each guest can hold its plan before the capture
  FORK_NET=$(vx network create --name "m1f-$name" --tag m1f --range "10.70.$octet.0/24" --json | field id); keep FORK_NET
  FA_IP=10.70.$octet.11 FB_IP=10.70.$octet.12; keep FA_IP FB_IP
  plan() { python3 -c 'import json,sys; k="self_old self_new self_port peer_old peer_new peer_port".split()
v=sys.argv[1:]; v[2],v[5]=int(v[2]),int(v[5]); print(json.dumps(dict(zip(k,v))))' "$@"; }
  plan "$A_IP" "$FA_IP" "$PORT" "$B_IP" "$FB_IP" 9000 > "$R/plan.json"
  plan "$B_IP" "$FB_IP" 9000 "$A_IP" "$FA_IP" "$PORT" > "$R/plan-server.json"
  vx machine fs write "$A" "$D/plan.json" --input "$R/plan.json" > /dev/null
  vx machine fs write "$B" "$D/plan.json" --input "$R/plan-server.json" > /dev/null
  if [ -n "${P2_AGENT:-}" ]; then
    vx network get "$FORK_NET" --json > "$R/network.json"
    [ "$(field range < "$R/network.json")" = "10.70.$octet.0/24" ] || stop "fork range mismatch"
    vx machine list --network "$FORK_NET" --json | python3 -c 'import json,sys
if json.load(sys.stdin).get("machines", []): sys.exit("fork network already has machines")'
  fi
  guest "$A" "touch $D/control/hold"
  until_guest "$A" 5 "tail -1 $D/client.jsonl | grep -q '\"event\":\"hold\"'" || stop "no barrier"
  if ebpf; then
    touch "$R/ebpf"
    sha256sum -c "$RUN/agent.sha256"
    for m in $A $B; do
      vx machine fs write "$m" "$CODE/parallax-agent" --mode 755 --input "$P2_AGENT" > /dev/null
      guest "$m" "set -e; grep CapEff /proc/self/status; uname -r; $CODE/parallax-agent --probe" | tee "$R/probe-$m.txt"
      grep -q TCX-PROBE-OK "$R/probe-$m.txt" || stop "TCX probe failed"
      vx machine fs write "$m" "$CODE/agent_probe.py" --input "$HERE/agent_probe.py" > /dev/null
      background "$m" "python3 $CODE/agent_probe.py launch $D $CODE/parallax-agent" supervisor.log
    done
  else
    for m in $A $B; do background "$m" "python3 $CODE/translate.py $D/plan.json" translate.log; done
  fi
  for m in $A $B; do until_guest "$m" 5 "grep -q armed $D/translate.log" || { guest "$m" "cat $D/translate.log"; stop "translator did not arm"; }; done
  if ebpf; then
    collect_agent_pair armed "$A" "$B"
    python3 "$HERE/check_agent.py" "$R" armed > "$R/armed-health.json" || stop "agent pre-capture health checks"
  fi
  # --- the state to capture
  trap 'resume_sources || true' EXIT
  if [ "$kind" = inflight ]; then
    # The server stops first; then the client sends one message, which nothing can acknowledge.
    sleep 0.3; vx machine pause "$B" --wait; stamp server-paused
    guest "$A" "rm -f /opt/parallax/$name/control/hold; exec python3 $CODE/packets.py $D/wire.pcap --port $PORT --gate $D/queue.txt" \
      | tee "$R/gate.txt" || stop "data in flight could not be established"
    vx machine pause "$A" --wait; stamp both-paused
  else
    sleep 0.3; stamp pause-start; vx machine pause "$A" --wait; vx machine pause "$B" --wait; stamp both-paused
  fi
  PA=$(vx machine capture "$A" --name "m1f-$name-a" --tag m1f --json | field id); keep PA
  PB=$(vx machine capture "$B" --name "m1f-$name-b" --tag m1f --json | field id); keep PB
  vx point wait "$PA"; vx point wait "$PB"; stamp points-ready
  resume_sources || stop "sources did not resume"; stamp both-resumed; trap - EXIT
  if ebpf; then
    for m in $A $B; do
      guest "$m" "touch $D/release-original"
      until_guest "$m" 5 "grep -q original-released $D/translate.log" || stop "original still gated"
      fetch "$m" translate.log "$R/original/agent-$m.log"
    done
  fi
  # --- both forks at once
  ca=$(vx disk copy "$(boot_of "$PA")" --name "m1f-$name-a-boot" --tag m1f --json | field id)
  keep ca
  cb=$(vx disk copy "$(boot_of "$PB")" --name "m1f-$name-b-boot" --tag m1f --json | field id)
  keep cb
  vx disk wait "$ca"; vx disk wait "$cb"
  fork_machine() { vx machine create "$1" --point "$2" --name "m1f-$name-$3" --tag m1f --net "eth0=$FORK_NET:$4" \
    --known-as "eth0=$3" --egress eth0=none --wait --json | field id > "$R/$3.id"; }
  stamp forks-asked
  fork_machine "$ca" "$PA" node-a "$FA_IP" & n=$!; fork_machine "$cb" "$PB" node-b "$FB_IP" || true; wait $n || true
  FA=$(cat "$R/node-a.id"); FB=$(cat "$R/node-b.id"); keep FA FB; stamp forks-running
  [ -n "$FA" ] && [ -n "$FB" ] || stop "a fork was not created"
  if ebpf; then
    for m in "$FA" "$FB"; do
      until_guest "$m" 10 "grep -q '\"translated\"' $D/translate.log || grep -q '\"failed\"' $D/agent.stderr || [ -f $D/agent-exit.json ]" || true
    done
    collect_agent_pair restored "$FA" "$FB"
    python3 "$HERE/check_agent.py" "$R" restored > "$R/restored-health.json" || stop "agent post-restore health checks"
  else
    for m in $FA $FB; do
      until_guest "$m" 10 "grep -q '\"translated\"' $D/translate.log" || { guest "$m" "cat $D/translate.log"; stop "the translator did not act in a fork"; }
    done
  fi
  if [ -n "${P2_AGENT:-}" ]; then
    [ "$(address "$FA")" = "$FA_IP" ] && [ "$(address "$FB")" = "$FB_IP" ] || stop "fork IP mismatch"
  fi
  stamp translation-confirmed
  for m in $FA $FB; do guest "$m" "pgrep tcpdump > /dev/null && echo capture-survived || echo capture-ended"; done | tee "$R/capture.txt"
  if grep -q ended "$R/capture.txt"; then
    for m in $FA $FB; do background "$m" "tcpdump -i eth0 --immediate-mode -n -U -w $D/late.pcap tcp port 9000" late.log; done; sleep 1; fi
  for m in $A $B $FA $FB; do vx machine get "$m" --json > "$R/$m.json"
    guest "$m" "hostname; ip addr; ip route; cat /proc/net/tcp; nft list ruleset" > "$R/network-early-$m.txt"; done
  # --- observe: separate challenges, then release what is held
  collect original before; collect fork before
  python3 "$HERE/tcp_proof.py" challenges > "$R/challenges.json"
  challenge "$A" original client; challenge "$B" original server; challenge "$FA" fork client; challenge "$FB" fork server
  stamp release; for m in $A $FA; do guest "$m" "rm -f /opt/parallax/$name/control/hold"; done
  local goal='[ $(grep -c "\"client_challenge\":\"[0-9a-f]\{32\}\",\"server_challenge\":\"[0-9a-f]\{32\}\"" '$D'/client.jsonl) -ge 40 ]'
  until_guest "$FA" 45 "$goal" || echo "the fork did not reach 40 challenged messages in 45 s"
  until_guest "$A" 15 "$goal" || echo "the original did not reach 40 challenged messages in 15 s"
  collect fork after; collect original after
  # --- packets and kernel state, before the probe, whose own handshake is expected
  fetch "$A" wire.pcap "$R/wire-original-client.pcap"; fetch "$B" wire.pcap "$R/wire-original-server.pcap"
  fetch "$FA" wire.pcap "$R/wire-fork-client.pcap"; fetch "$FB" wire.pcap "$R/wire-fork-server.pcap"
  if grep -q ended "$R/capture.txt"; then fetch "$FA" late.pcap "$R/wire-late-client.pcap"; fetch "$FB" late.pcap "$R/wire-late-server.pcap"; fi
  if [ "$kind" = inflight ]; then fetch "$A" queue.txt "$R/queue-original.txt"; fetch "$FA" queue.txt "$R/queue-fork.txt"; fi
  for m in $A $B $FA $FB; do guest "$m" "ip addr; cat /proc/net/tcp; nft list ruleset; cat $D/translate.log; cat /proc/sys/net/ipv4/conf/eth0/arp_announce" > "$R/network-late-$m.txt"; done
  if ebpf; then
    # A fresh connection can resolve the gateway for a stalled one, so record this state first.
    collect_agent_pair inherited "$FA" "$FB"
    python3 "$HERE/check_agent.py" "$R" inherited > "$R/inherited-health.json" \
      || echo "inherited traffic: see inherited-health.json"
    stamp inherited-observed
  fi
  guest "$FA" "python3 $CODE/tcp_proof.py client node-b --count 1" > "$R/fork/probe.jsonl" || echo "the probe by name failed"
  if ebpf; then sleep 0.5; fi
  fetch "$FA" translate.log "$R/translate-client.log"
  fetch "$FB" translate.log "$R/translate-server.log"
  if ebpf; then
    collect_agent_pair final "$FA" "$FB"
    collect_arp "$FA" client; collect_arp "$FB" server
  fi
  collect original final; collect fork final
  judge | tee "$R/verdict.txt"
}

judge() {  # evidence only; can be run again at any time
  local kind=${name%-*} control=0 logs=0 wire=0 order=0 health=0 arp=0 flag=
  [ "$kind" != inflight ] || flag=--in-flight
  cp "$R"/original/*.jsonl "$R/control/"
  python3 "$HERE/tcp_proof.py" verify-branch --dir "$R/control" --client-challenge "$(nonce original client)" \
    --server-challenge "$(nonce original server)" 2>&1 || control=1
  python3 "$HERE/tcp_proof.py" verify-fork --dir "$R" 2>&1 || logs=1
  python3 "$HERE/packets.py" "$R" $flag 2>&1 || wire=$?
  python3 - "$R" "$kind" 2>&1 <<'EOF' || order=1
import json, sys
from pathlib import Path
root, kind = Path(sys.argv[1]), sys.argv[2]
rows = lambda name: [json.loads(line) for line in (root / name).read_text().splitlines() if line.startswith("{")]
times = dict(line.split() for line in (root / "times.txt").read_text().splitlines())
for role in ("client", "server"):
    done = next(r for r in rows(f"translate-{role}.log") if r["event"] == "translated")
    print(f"translator, {role}: rules and address in place {1000*done['after_first_event']:.1f} ms after the first address event")
acks = [r for r in rows("fork/client-after.jsonl") if r["event"] == "ack"]
done = next(r for r in rows("translate-client.log") if r["event"] == "translated")
if kind == "ordinary":  # one guest clock for both
    release = [r for r in rows("fork/client-after.jsonl") if r["event"] == "release"][-1]
    print(f"translation came {release['t'] - done['t']:.2f} s before the client's release")
    if release["t"] <= done["t"] or float(times["release"]) <= float(times["translation-confirmed"]): sys.exit("released before translation")
    first = next((r for r in acks if r["t"] > release["t"]), None)
    if first is None: sys.exit("no message acknowledged between the release and the end of the 45 s wait")
    print(f"first message acknowledged {1000*(first['t'] - release['t']):.0f} ms after release")
else:
    first = next(r for r in acks if r["t"] > done["t"])
    print(f"first acknowledgement {1000*(first['t'] - done['t']):.0f} ms after translation (message {first['seq']})")
EOF
  if [ -f "$R/ebpf" ]; then
    if [ -d "$R/diagnostics" ]; then
      python3 "$HERE/check_agent.py" "$R" final > "$R/final-health.json" || health=1
      python3 "$HERE/arp.py" "$R" | tee "$R/arp-verdict.json" || arp=$?
    else
      python3 "$HERE/check_agent.py" "$R" || health=1
    fi
  fi
  local result=PASS
  if [ $control = 1 ] || [ $wire = 2 ] || [ $order = 1 ]; then result=INCONCLUSIVE; fi
  if [ "$health" = 1 ] || [ "$arp" != 0 ]; then result=INCONCLUSIVE; fi
  if [ $wire = 1 ] && [ $control = 0 ]; then result=FAIL; fi
  if [ $logs = 1 ] && [ $result = PASS ]; then result=FAIL; fi
  echo "RESULT $name: $result (control=$control logs=$logs packets=$wire order=$order health=$health arp=$arp; 0 is good)"
}

remove_forks() {
  local x failed=0
  for x in ${FA:-} ${FB:-}; do
    VX_TIMEOUT=18 vx machine stop "$x" --wait && VX_TIMEOUT=12 vx machine remove "$x" --disks all || failed=1
  done
  if [ -z "${FA:-}" ] && [ -n "${ca:-}" ]; then VX_TIMEOUT=12 vx disk remove "$ca" || failed=1; fi
  if [ -z "${FB:-}" ] && [ -n "${cb:-}" ]; then VX_TIMEOUT=12 vx disk remove "$cb" || failed=1; fi
  for x in ${PA:-} ${PB:-}; do VX_TIMEOUT=12 vx point remove "$x" || failed=1; done
  [ -z "${FORK_NET:-}" ] || VX_TIMEOUT=12 vx network remove "$FORK_NET" || failed=1
  [ "$failed" = 0 ] || return 1
  FA= FB= PA= PB= FORK_NET= ca= cb=; keep FA FB PA PB FORK_NET ca cb
}

cleanup() {
  local x k m failed=0
  for x in ${A:-} ${B:-}; do
    VX_TIMEOUT=18 vx machine stop "$x" --wait && VX_TIMEOUT=12 vx machine remove "$x" --disks all || failed=1
  done
  if [ -z "${A:-}" ] && [ -n "${DISK_a:-}" ]; then VX_TIMEOUT=12 vx disk remove "$DISK_a" || failed=1; fi
  if [ -z "${B:-}" ] && [ -n "${DISK_b:-}" ]; then VX_TIMEOUT=12 vx disk remove "$DISK_b" || failed=1; fi
  [ -z "${SRC_NET:-}" ] || VX_TIMEOUT=12 vx network remove "$SRC_NET" || failed=1
  for k in machine disk point network; do vx $k list --json > "$RUN/after-${k}s.json"; done
  for m in $M0; do vx machine get "$m" --json > "$RUN/m0-after-$m.json"
    cmp "$RUN/m0-before-$m.json" "$RUN/m0-after-$m.json" || stop "Milestone 0 record changed"; echo "$m unchanged"; done
  vx cluster pool | tee "$RUN/pool-after.txt"
  python3 - "$RUN" <<'EOF' || failed=1
import re, sys
changed = False
for kind in ("machines", "disks", "points", "networks"):
    before, after = (set(re.findall(r'"id":\s*"([^"]+)"', open(f"{sys.argv[1]}/{w}-{kind}.json").read())) for w in ("before", "after"))
    print(kind, "left over:", sorted(after - before), "missing:", sorted(before - after))
    changed |= before != after
sys.exit(int(changed))
EOF
  return "$failed"
}

case $phase in
all)
  step() { bash "$0" "$@" 2>&1; }
  result() { grep -oE "RESULT $1: [A-Z]+" "$BASE/current-final/$1/verdict.txt" 2>/dev/null | cut -d' ' -f3 || echo INCONCLUSIVE; }
  try() {  # one attempt, always followed by its removal
    source "$BASE/current-final/state"
    [ "$(elapsed)" -lt $LAST_ATTEMPT ] || { echo "SKIPPED $1: $(elapsed) s elapsed"; return 1; }
    if ! step attempt "$1"; then
      mkdir -p "$BASE/current-final/$1"
      echo "RESULT $1: INCONCLUSIVE (the attempt stopped early)" | tee -a "$BASE/current-final/$1/verdict.txt"
      step recover-originals "$1" || echo "WARNING: original recovery needs inspection"
    fi
    step remove-forks "$1" || { echo "WARNING: removal incomplete"; removal_failed=1; }; }
  removal_failed=0
  step preflight || exit 2
  if step setup; then
    if [ "${P2_MODE:-}" != rerun ]; then try ordinary-1 || true; fi
    if [ "${P2_MODE:-}" = rerun ]; then
      try ordinary-2 || true
    elif [ -n "${P2_AGENT:-}" ]; then
      if [ "$removal_failed" = 0 ] && [ "$(result ordinary-1)" = PASS ]; then try ordinary-2 || true; fi
    elif [ "$(result ordinary-1)" != FAIL ]; then
      try inflight-1 || true
      if [ "$(result inflight-1)" = INCONCLUSIVE ]; then try inflight-2 || true; fi
      try ordinary-2 || true
    fi
  fi
  step cleanup || { echo "WARNING: cleanup incomplete"; removal_failed=1; }
  grep -h ^RESULT "$BASE"/current-final/*/verdict.txt || true
  source "$BASE/current-final/state"; echo "elapsed $(elapsed) s of $LIMIT"
  [ "$removal_failed" = 0 ] || exit 2
  if [ -n "${P2_AGENT:-}" ]; then
    if [ "${P2_MODE:-}" != rerun ]; then [ "$(result ordinary-1)" = PASS ] || exit 1; fi
    [ "$(result ordinary-2)" = PASS ] || exit 1
  fi ;;
preflight | setup | cleanup) $phase; echo "[$phase done, $(elapsed) s elapsed]" ;;
attempt) attempt; echo "[$name done, $(elapsed) s elapsed]" ;;
judge) judge ;;
recover-originals) recover_originals ;;
remove-forks) diagnose_and_remove_forks ;;
*) stop "unknown phase" ;;
esac
