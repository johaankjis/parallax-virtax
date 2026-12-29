# What comes from others

Parts of Parallax were adapted from [Virtax](https://github.com/boxd-sh/virtax) 0.1.19, commit `bf8e61e60e770c839b10fc7e5bd153cf838e2e04`.

> Copyright (c) 2026 Azin Tech Operating Company B.V.

| Here | From | Terms here |
|---|---|---|
| `agent/src/service.rs`, lines 63-94: the `Raw` codec | [`guest/init/src/services.rs`, lines 551-586](https://github.com/boxd-sh/virtax/blob/bf8e61e60e770c839b10fc7e5bd153cf838e2e04/guest/init/src/services.rs#L551-L586) | PolyForm Noncommercial 1.0.0 with the Virtax Small Company Exception, as in Virtax |
| `agent/src/service.rs`, lines 374-417: the outline of `Service` and its `configure` and `hook` | [`plugins/try/src/bin/try-guest-service.rs`, lines 25-59](https://github.com/boxd-sh/virtax/blob/bf8e61e60e770c839b10fc7e5bd153cf838e2e04/plugins/try/src/bin/try-guest-service.rs#L25-L59), Virtax's example of a guest service | PolyForm Noncommercial 1.0.0 with the Virtax Small Company Exception, as in Virtax |
| `agent/src/service.rs`, lines 36-61: names, numbers and types of the messages | `guest/init/proto/virtax/init/guest.proto` and `init.proto` | [Apache-2.0](LICENSES/Apache-2.0.txt), written again in Rust |
| `block` in `cli/test/fake/cluster.ts` and `cli/test/fake/model.ts` | `sdk/typescript/src/testing/control.ts` | [Apache-2.0](LICENSES/Apache-2.0.txt), changed |

Required Notice: Copyright (c) 2026 Azin Tech Operating Company B.V.

**The two adapted sections** were changed for Parallax and keep Virtax's terms: [PolyForm Noncommercial 1.0.0](LICENSES/PolyForm-Noncommercial-1.0.0.md) with the
[Virtax Small Company Exception](LICENSES/LicenseRef-Virtax-Small-Company-Exception.md). They are not under MIT. The agent does not build without them, so whoever uses the agent as a whole has to keep to these terms as well,
or replace the two sections. The coordinator, the command and everything else do not contain them.

**Fetched, not included.** `npm ci` and `cargo` download the packages in the lock files, the Virtax SDK (Apache-2.0) among them, each under its own license. PostgreSQL, its image and the Debian packages of the
demonstration are downloaded too. This repository has no built agent. Whoever publishes one has to add the source of the eBPF programs, the GPL text and the notices of all crates.

Parallax is not affiliated with Virtax, Boxd or PostgreSQL.

## Original TCP continuity fixture

`tests/tcp/tcp_proof.py` originated in the Milestone 1 ZIP delivered by ChatGPT on December 24, 2026 as a standalone standard-library Python TCP continuity test for Parallax. The project owner verified that origin against the original conversation. The initial Git import matches the delivered fixture byte for byte. The T3 coding agent then hardened it for the live experiments. No external source or third-party licensed code was identified in the delivered fixture. The owner approved publishing the fixture as original project code under [MIT](LICENSE).
