# Sourced by live-final.sh. Keep observation best effort and independent of cleanup.
collect_agent_guest() {
  local machine=$1 stage=$2 role=$3 file
  local destination=$R/diagnostics/$stage/$role
  mkdir -p "$destination"
  if [ -z "$machine" ]; then
    echo "guest ID unavailable" > "$destination/unavailable.txt"
    return 0
  fi
  VX_DIAGNOSTICS=1 VX_TIMEOUT=12 vx machine exec "$machine" --no-terminal --timeout 8s -- \
    python3 "$CODE/agent_probe.py" inspect "$D" < /dev/null > "$destination/state.json" \
    || echo "inspection exec failed ($?)" >> "$destination/unavailable.txt"
  if [ "$stage" = before-removal ]; then
    for file in translate.log agent.stderr supervisor.log agent-process.json agent-exit.json client.jsonl server.jsonl wire.pcap arp.pcap tcpdump.log arpdump.log late.pcap late.log; do
      VX_DIAGNOSTICS=1 VX_TIMEOUT=4 fetch "$machine" "$file" "$destination/$file" \
        || echo "$file unavailable ($?)" >> "$destination/unavailable.txt"
    done
  fi
  return 0
}

collect_agent_pair() {
  local stage=$1 client=$2 server=$3 job
  collect_agent_guest "$client" "$stage" client & job=$!
  collect_agent_guest "$server" "$stage" server || true
  wait "$job" || true
}

collect_arp() {  # after every other observation; the contrast sends two ARP requests of its own
  local machine=$1 role=$2
  VX_DIAGNOSTICS=1 VX_TIMEOUT=8 fetch "$machine" arp.pcap "$R/arp-$role.pcap" || echo "$role: no ARP capture"
  VX_DIAGNOSTICS=1 VX_TIMEOUT=8 fetch "$machine" wire.pcap "$R/wire-final-$role.pcap" || echo "$role: no final TCP capture"
  VX_DIAGNOSTICS=1 VX_TIMEOUT=12 vx machine exec "$machine" --no-terminal --timeout 8s -- \
    python3 "$CODE/agent_probe.py" arp-contrast "$D" < /dev/null > "$R/arp-contrast-$role.json" \
    || echo "$role: no ARP contrast"
}

diagnose_and_remove_forks() {
  if [ -f "$R/ebpf" ]; then
    # A fork create can return its ID before its sibling or before state is saved.
    if [ -z "${FA:-}" ] && [ -n "${ca:-}" ] && [ -s "$R/node-a.id" ]; then FA=$(<"$R/node-a.id"); fi
    if [ -z "${FB:-}" ] && [ -n "${cb:-}" ] && [ -s "$R/node-b.id" ]; then FB=$(<"$R/node-b.id"); fi
    collect_agent_pair before-removal "${FA:-}" "${FB:-}" || true
  fi
  remove_forks
}

recover_originals() {
  local machine phase recovery=0
  for machine in ${A:-} ${B:-}; do
    phase=$(VX_TIMEOUT=8 vx machine get "$machine" --json | field phase) || recovery=1
    if [ "$phase" = paused ]; then
      VX_TIMEOUT=12 vx machine resume "$machine" --wait || recovery=1
    fi
    if [ -f "$R/ebpf" ]; then
      # This marker is sent only to the two disposable source guests.
      VX_TIMEOUT=8 guest "$machine" "touch $D/release-original" || recovery=1
    fi
  done
  return "$recovery"
}
