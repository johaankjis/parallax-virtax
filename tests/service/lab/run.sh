#!/bin/bash
# Rehearses live_service.py against the local stand-in and the real service binary. No Virtax, cloud, root or KVM.
# Usage: [LAB_FAULT=...] [LAB_SIGNAL="NAME STAGE"] run.sh WORKDIR AGENT EVIDENCE     as tests/group/lab/run.sh
set -euo pipefail
work=$(realpath "$1"); agent=$(realpath "$2"); mkdir -p "$3"; evidence=$(realpath "$3")
here=$(cd "$(dirname "$0")" && pwd); runner=$here/../live_service.py
image=${LAB_IMAGE:-e799656bf5cbfd5bd56b71324e6e35daf53db6c101d2e224bf62e102f8b303ef}
lab=$(mktemp -d "${TMPDIR:-/tmp}/lab.XXXX")  # short: unix socket paths are limited
touch "$lab/log" "$lab/out"
trap 'kill $cluster 2> /dev/null || true; wait $cluster 2> /dev/null || true; rm -rf "$lab"' EXIT
LD_LIBRARY_PATH=$(find "$work/qemu" -name '*.so*' -printf '%h\n' | sort -u | paste -sd:) \
  python3 "$here/stand_in.py" serve "$work" "$lab" "$agent" "$image" > "$lab/log" 2>&1 & cluster=$!
mkdir "$lab/bin"
printf '#!/bin/sh\nexec python3 "%s" vx "$@"\n' "$here/stand_in.py" > "$lab/bin/vx"; chmod +x "$lab/bin/vx"
until grep -q READY "$lab/log"; do kill -0 $cluster || { cat "$lab/log"; exit 1; }; sleep 0.2; done
export PATH=$lab/bin:$PATH PARALLAX_LAB=$lab PARALLAX_EVIDENCE=$evidence PYTHONDONTWRITEBYTECODE=1
digest=$(python3 "$runner" checksums | awk '/^runner/ {print $2}')
python3 "$runner" run "$(git -C "$here" rev-parse HEAD)" "$image" "$(sha256sum < "$agent" | cut -d' ' -f1)" \
  "$digest" > "$lab/out" 2>&1 & pid=$!
tail -s 0.2 -f --pid=$pid -n +1 "$lab/out" & shown=$!
if [ -n "${LAB_SIGNAL:-}" ]; then
  until grep -q "\] ${LAB_SIGNAL#* }" "$lab/out"; do kill -0 $pid || break; sleep 0.05; done
  kill -"${LAB_SIGNAL% *}" $pid
fi
status=0; wait $pid || status=$?
if [ "$status" = 137 ]; then
  status=0; python3 "$runner" recover "$(sed -n 's/^evidence: //p' "$lab/out")" || status=$?
fi
wait $shown || true; echo "runner's exit status: $status"
grep LAB "$lab/log" || true
exit "$status"
