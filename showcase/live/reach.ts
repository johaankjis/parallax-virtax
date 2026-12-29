#!/usr/bin/env node
// For the recording: from the fork's client, tries to open TCP to PostgreSQL in the fork or in the original. The same probe as the accepted isolation check.
//   reach.ts fork|original pg-1|pg-2|pg-3      PARALLAX_STAGE is the directory of `smoke.ts stage`. Prints no address.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { virtaxCloud } from "../../cli/src/cloud.ts";
import { text, within } from "../../cli/src/scope.ts";
import { FORK } from "./smoke.ts";
const [side, member] = process.argv.slice(2), dir = join(process.env["PARALLAX_STAGE"] ?? "", "command/operations");
let code = 1;
try {
  if (!["fork", "original"].includes(side!) || !["pg-1", "pg-2", "pg-3"].includes(member!) || !existsSync(dir)) throw new Error("reach fork|original pg-1|pg-2|pg-3");
  const op = readdirSync(dir).filter((f) => /^op-[0-9a-f]{16}\.json$/.test(f)).map((f) => JSON.parse(readFileSync(join(dir, f), "utf8"))).find((j) => j.fork === FORK && j.outcome === "complete");
  if (!op) throw new Error("there is no such fork");
  const client = op.owned.find((o: { key: string }) => o.key === "machine-client").id, to = op.members.find((m: { name: string }) => m.name === member)[side === "fork" ? "new" : "old"];
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(to)) throw new Error("no address");
  const cloud = await virtaxCloud();
  const r = await within(20_000, [], (call) => cloud.exec(client, ["timeout", "2", "bash", "-c", `exec 3<>/dev/tcp/${to}/5432`], {}, call));
  code = r.code ?? 1;
  console.log(`fork's client -> ${side}'s ${member}, port 5432: ${code === 0 ? "connected" : code === 124 ? "no answer in 2 s" : `failed (${code})`}`);
  await cloud.close();
} catch (e) { console.error(text(e)); }
process.exit(code);
