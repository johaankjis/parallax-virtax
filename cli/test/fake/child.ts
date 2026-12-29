// A process of its own that forks group "shop" as "one". It says "paused" and then holds still at the first captures, to be killed.
import { load, SMALL } from "./support.ts";
import { loadCloud } from "./wire-load.ts";

const [state, endpoint] = process.argv.slice(2) as [string, string];
const make = await load();
const cloud = await (await loadCloud())({ endpoint, apiKey: "test" });
let said = false;
await make({ cloud, state, limits: SMALL, onJournal: async (journal) => {
  if (journal.state !== "capturing") return;
  if (!said) { said = true; process.stdout.write("paused\n"); }
  await new Promise(() => setInterval(() => {}, 1000));
} }).fork({ group: "shop", name: "one" });
