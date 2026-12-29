# Group agent interface, version 1

What a coordinator gives the guest agent and what it gets back. The types are in
[agent/interface.ts](../agent/interface.ts). This is a prototype interface and may change.

For the registered Virtax service, see the [RPC contract and readiness checks](phase-2b-service.md).

## Files

`parallax-agent group DIRECTORY` runs as root in each guest. The directory is new for
every generation and is captured with the guest.

| File | Written by | Meaning |
|---|---|---|
| config.json | Coordinator, before the start | GroupConfig. Unknown fields are refused |
| status.json | Agent, by rename | AgentStatus. Never partly written |
| release | Coordinator, in originals only | Its existence is the request |

Standard output has one JSON line for armed, active, released and expired. Standard error
has failures. An error before `armed` ends the process with status 1, leaves no status.json
and leaves traffic flowing. Released and expired end with 0.

## Sequence

1. Plan the forks' addresses. Write config.json and start the agent in every member.
2. Wait until every member is `armed`. From the first arming on, TCP between members is held
   and will be sent again; traffic outside the group is not held.
3. Check that **both ends list every flow**: (self, local_port, peer, peer_port) in one status
   is (peer, peer_port, self, local_port) in the other's. An agent sees one end only, so this
   check belongs to the coordinator. If it fails, or `not_established` has SYN_SENT or
   SYN_RECV, release all and try again with a new generation.
4. Pause all, capture all, resume all. Then create `release` in every original, also after an
   error. If this takes longer than max_gate_seconds the original opens its gate itself.
5. Start the forks on their planned addresses. The agents activate without a further request.
6. A fork is ready when `ready` is true, `address` is its new address and `generation` is this
   one. Before activation it still shows the original's `armed` status. The group is ready when
   every member is. Give up and remove the forks if one is `failed` or `expired`, or on a
   deadline of the coordinator's own.
7. While active, a status whose `sequence` stands still for several seconds means that the agent
   has stopped. Its programs are then detached and inherited traffic no longer flows.

A connection is `closed` when its socket has gone. That is normal and not a failure.

## What a guest's applications see

* Inherited connections keep their sockets, ports and old addresses.
* New connections between members must use new addresses or names. The old addresses of
  other members are dropped and counted as `unplanned`.
* While the gate is closed, nothing arrives and nothing fails. Traffic goes on within about a second
  of its opening. A connect() begun in an original meanwhile waits for TCP's next try, which took up
  to 10 seconds more after 60 seconds. An application's own limits still count: a query timeout, TCP_USER_TIMEOUT, or
  keepalives set shorter than the time the gate is closed.
* A connection that was opening or closing at the capture is not carried over. In a fork, an
  application that was in connect() gets a timeout error about ten seconds after activation.
* The agent changes three things in a fork: eth0's arp_announce, the old address on lo, and
  ip_local_reserved_ports, to which it adds the inherited local ports.
