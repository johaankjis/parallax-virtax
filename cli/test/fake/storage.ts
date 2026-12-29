// Failing storage: the n-th journal write, or line of events, of one state directory, or everything from it on.
import { Store } from "../../src/store.ts";
import type { Journal } from "../../src/types.ts";

/** `before`: nothing was written. `after`: it is there and can be read, but the writer was told that it failed, as by a sync. */
export interface Broken { readonly what: "journal" | "event"; readonly when: "before" | "after"; hits(n: number, journal?: Journal): boolean }
interface Seen { journal: number; event: number; hit: boolean; broken: Broken | undefined }

const stores = new Map<string, Seen>();
const { writeJournal, event } = Store.prototype;
const turn = (root: string, what: Broken["what"], journal?: Journal): Broken["when"] | undefined => {
  const seen = stores.get(root);
  if (!seen) return undefined;
  const n = (seen[what] += 1);
  if (seen.broken?.what !== what || !seen.broken.hits(n, journal)) return undefined;
  seen.hit = true;
  return seen.broken.when;
};
Store.prototype.writeJournal = async function (journal) {
  const when = turn(this.root, "journal", journal);
  if (when !== "before") await writeJournal.call(this, journal);
  if (when) throw new Error("EIO");
};
Store.prototype.event = function (one) {
  const when = turn(this.root, "event");
  if (when !== "before") event.call(this, one);
  if (when) throw new Error("EIO");
};

/** Counts what is written to a state directory from now on, and lets some of it fail. */
export function breaking(root: string, broken?: Broken): { readonly seen: Readonly<Seen>; heal(): void } {
  const seen: Seen = { journal: 0, event: 0, hit: false, broken };
  stores.set(root, seen);
  return { seen, heal: () => void stores.delete(root) };
}
