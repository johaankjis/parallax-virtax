#!/usr/bin/env node
/**
 * For the recording: asks PostgreSQL in the original or in the fork, through the Virtax SDK and psql in the machine itself. Prints what psql prints.
 *
 *   sql.ts original|fork [pg-1|pg-2|pg-3] SQL
 *
 * Only on the machines that `smoke.ts stage` has made, and on a fork of them: PARALLAX_STAGE is its directory.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { virtaxCloud } from "../../cli/src/cloud.ts";
import { text, within } from "../../cli/src/scope.ts";
import { FORK, stateOf } from "./smoke.ts";

export function machine(directory: string, side: string, member: string): string {
  const load = (path: string) => JSON.parse(readFileSync(path, "utf8"));
  if (side === "original") return load(join(directory, "machines.json"))[member];
  const operations = join(stateOf(directory), "operations"), files = existsSync(operations) ? readdirSync(operations).filter((f) => /^op-[0-9a-f]{16}\.json$/.test(f)) : [];
  const fork = files.map((f) => load(join(operations, f))).find((j) => j.fork === FORK && j.outcome === "complete");
  if (!fork) throw new Error(`there is no fork ${FORK}`);
  return fork.owned.find((o: { key: string; id: string }) => o.key === `machine-${member}`).id;
}

if (import.meta.main) {
  const [side = "", ...rest] = process.argv.slice(2), member = rest.length === 2 ? rest[0]! : "pg-1", sql = rest.at(-1), directory = process.env["PARALLAX_STAGE"];
  let code = 1;
  try {
    if (!directory || !["original", "fork"].includes(side) || !["pg-1", "pg-2", "pg-3"].includes(member) || !sql || rest.length > 2) throw new Error("sql.ts original|fork [pg-1|pg-2|pg-3] SQL, after sourcing terminal.sh");
    const cloud = await virtaxCloud();
    const answer = await within(20_000, [], (call) => cloud.exec(machine(directory, side, member), ["/usr/lib/postgresql/17/bin/psql", "-h", "/var/lib/parallax-pg/run", "-U", "postgres", "-d", "parallax", "-X", "-P", "pager=off", "-P", "footer=off", "-c", sql], { user: "postgres" }, call));
    process.stdout.write(answer.stdout);
    process.stderr.write(answer.stderr);
    code = answer.code ?? 1;
    await cloud.close();
  } catch (error) {
    process.stderr.write(`${text(error)}\n`);
  }
  process.exit(code);
}
