/** Addresses of a fork, chosen before the capture. */
import type { GroupMember } from "../../agent/interface.ts";

const number = (ip: string): number => ip.split(".").reduce((all, part) => all * 256 + Number(part), 0);
const address = (n: number): string => [24, 16, 8, 0].map((shift) => (n >>> shift) & 255).join(".");

export function ipv4(ip: string): boolean {
  const parts = ip.split(".");
  return parts.length === 4 && parts.every((p) => /^(0|[1-9]\d{0,2})$/.test(p) && Number(p) <= 255);
}

export function isPrivate(ip: string): boolean {
  if (!ipv4(ip)) return false;
  const [a, b] = ip.split(".").map(Number) as [number, number];
  return a === 10 || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168);
}

export function block(range: string): { first: number; last: number } {
  const [ip = "", bits = ""] = range.split("/");
  if (!ipv4(ip) || !/^\d+$/.test(bits) || Number(bits) > 32) throw new Error(`not an IPv4 range: ${range}`);
  const size = 2 ** (32 - Number(bits)), first = Math.floor(number(ip) / size) * size;
  return { first, last: first + size - 1 };
}

/** The /24s of `pool` that touch neither a known range nor a used address. The cluster still has the last word. */
export function* ranges(pool: string, known: readonly string[], used: readonly string[]): Generator<string> {
  const all = block(pool), blocks = known.map(block), addresses = used.filter(ipv4).map(number);
  for (let first = all.first; first + 255 <= all.last; first += 256) {
    const last = first + 255;
    if (blocks.some((b) => b.first <= last && b.last >= first) || addresses.some((a) => a >= first && a <= last)) continue;
    yield `${address(first)}/24`;
  }
}

/** Every member keeps its last octet where it can. .0, .1 and .255 are left to the network. */
export function assign(range: string, members: readonly { readonly name: string; readonly ip: string }[]): GroupMember[] {
  const { first } = block(range), taken = new Set<number>();
  const given = new Map<string, number>();
  for (const m of members) {
    const octet = number(m.ip) % 256;
    if (octet >= 2 && octet <= 254 && !taken.has(octet)) {
      taken.add(octet);
      given.set(m.name, octet);
    }
  }
  let next = 2;
  return members.map((m) => {
    let octet = given.get(m.name);
    if (octet === undefined) {
      while (taken.has(next)) next += 1;
      if (next > 254) throw new Error("too many members for one range");
      taken.add((octet = next));
    }
    return { name: m.name, old: m.ip, new: address(first + octet) };
  });
}
