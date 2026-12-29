# For the terminal that is recorded:  source showcase/live/terminal.sh DIRECTORY
# Sets the environment that the README asks for and gives the commands of the demonstration short names. Prints no secret.
if [ -z "${1:-}" ] || [ ! -f "$1/machines.json" ]; then
  echo "source terminal.sh DIRECTORY, the one that smoke.ts stage has named" >&2
else
  PARALLAX_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
  export PARALLAX_STAGE="$1" PARALLAX_STATE="$1/command" VIRTAX_API="${VIRTAX_API:-127.0.0.1}"
  [ -n "${VIRTAX_API_KEY:-}" ] || VIRTAX_API_KEY="$(cat ~/.config/parallax/virtax-api-key)"
  export VIRTAX_API_KEY
  # The machines of Milestone 0, as smoke.ts protects them.
  PARALLAX_PROTECT="$(node --input-type=module -e 'const { EXPECTED } = await import(process.argv[1]); console.log(EXPECTED.inventory.map((i) => i.slice(i.indexOf(":") + 1)).join())' "$PARALLAX_ROOT/cli/bench/live.ts")"
  export PARALLAX_PROTECT
  parallax() { node "$PARALLAX_ROOT/cli/src/main.ts" "$@"; }
  original() { node "$PARALLAX_ROOT/showcase/live/sql.ts" original "$@"; }
  fork() { node "$PARALLAX_ROOT/showcase/live/sql.ts" fork "$@"; }
  reach() { node "$PARALLAX_ROOT/showcase/live/reach.ts" "$@"; }
  CONNECTIONS="SELECT application_name, pid, client_port, backend_start FROM pg_stat_activity WHERE client_port > 0 ORDER BY 1"
  ROWS="SELECT count(*) AS rows, max(seq) AS last FROM workload_rows"
  TABLE="SELECT count(*) AS rows, sum(amount) AS amount FROM sacrificial_data"
  PS1='$ '
  HISTFILE=/dev/null
  clear
fi
