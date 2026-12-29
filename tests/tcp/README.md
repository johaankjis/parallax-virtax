# Milestone 1: TCP continuity fixture

A client sends one numbered message at a time, every 100 ms, over one TCP connection. The server
echoes it. Neither end can reconnect. The verifier decides from both ends' logs whether the **same
kernel socket** carried on. It needs Linux and Python 3, and makes no virtax calls.

```bash
python3 -m unittest discover -s tests/tcp -v
```

| File | Use |
|---|---|
| `tcp_proof.py` | Client, server, and the verifier of their logs |
| `packets.py` | Separate verdict from raw packet captures, in-flight data included |
| `translate.py` | Translates one inherited connection when its machine becomes a fork |
| `live-final.sh` | The [final live session](../../docs/milestone-1-final-session.md) |

Do not run the live script's `pkill` steps or a simulation of them beside the tests: they stop the
tests' own client and server.

The live experiment is in [docs/milestone-1-live-test.md](../../docs/milestone-1-live-test.md).

## What is checked

| Evidence | What it rules out |
|---|---|
| Kernel identity on every message: pid and start time, fd, socket inode, `SO_COOKIE`, both addresses | A reconnect or restart, even one the application hides |
| `TCP_INFO` bytes received = bytes read = exact size of messages 1..n | A new socket that carries on the old counter |
| Client and server addresses mirror each other | A proxy holding one side open |
| Exactly one `accept` on each server, none added later | A reconnect seen from the other end |
| Four secret nonces, one per machine, delivered after the fork and echoed on the connection | One branch's log used for both, or a fork talking to an original |
| Identical timestamped history up to the capture, in both branches | Two unrelated runs |
| Interface address differs from the socket's in the fork, and matches it in the original | A machine that is not a fork with its own network identity |
| A fresh connection by name reaches the fork's server only | Broken or leaking new connections |

The verifier ignores a final line that is cut off, because live logs are copied while being written.
Everything else that is unexpected is a failure.

## Controls

With `--control DIR`, a running fixture polls two files:

* `hold` (client): stop at a point where every message is acknowledged and nothing is in flight.
  The socket stays open. Remove the file to continue.
* `challenge` (both ends): a 32-digit hex nonce to put in every message from then on.

## Limits

* Logs do not prove which machine they came from. Keep the machine, network and packet evidence.
* The local fork tests rewrite a real run's logs into a fork's shape. They test the verifier. They
  say nothing about whether a connection survives a virtax fork, which is still **unproven**.
