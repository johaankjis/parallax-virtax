/** What a record has to look like, field by field: each one that has to be there, and no other. A record that is judged is first of all this. */

/** Undefined if the value is as it has to be; else where it is not, and how. */
export type Shape = (value: unknown, at: string) => string | undefined;

const shown = (value: unknown): string => (value === undefined ? "missing" : (JSON.stringify(value) ?? String(value)).slice(0, 80));
const when = (good: (value: unknown) => boolean, what: string): Shape => (value, at) => (good(value) ? undefined : `${at} is ${shown(value)}, not ${what}`);

export const text: Shape = when((v) => typeof v === "string", "a text");
export const said: Shape = when((v) => typeof v === "string" && v.trim() !== "", "a text that says something");
export const flag: Shape = when((v) => typeof v === "boolean", "true or false");
export const number: Shape = when((v) => typeof v === "number" && Number.isFinite(v) && v >= 0, "a number from 0");
export const time: Shape = when((v) => typeof v === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/.test(v) && !Number.isNaN(Date.parse(v)), "a time");
export const whole = (from = 0, to = Number.MAX_SAFE_INTEGER): Shape => when((v) => Number.isSafeInteger(v) && (v as number) >= from && (v as number) <= to, `a whole number from ${from}`);
export const like = (pattern: RegExp, what: string): Shape => when((v) => typeof v === "string" && pattern.test(v), what);
export const one = (...of: readonly unknown[]): Shape => when((v) => of.includes(v), of.map((o) => JSON.stringify(o)).join(" or "));
export const orNull = (shape: Shape): Shape => (value, at) => (value === null ? undefined : shape(value, at));
export const list = (shape: Shape): Shape => (value, at) => (Array.isArray(value) ? first(value.map((v, i) => () => shape(v, `${at}[${i}]`))) : `${at} is ${shown(value)}, not a list`);

export const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
/** Any names, each with a value of this shape. */
export const map = (shape: Shape): Shape => (value, at) => (object(value) ? first(Object.entries(value).map(([key, v]) => () => shape(v, `${at}.${key}`))) : `${at} is ${shown(value)}, not a record`);
/** These names, those of `more` or not, and no other. */
export const record = (must: Readonly<Record<string, Shape>>, more: Readonly<Record<string, Shape>> = {}): Shape => (value, at) => {
  if (!object(value)) return `${at} is ${shown(value)}, not a record`;
  const other = Object.keys(value).find((key) => !Object.hasOwn(must, key) && !Object.hasOwn(more, key));
  if (other !== undefined) return `${at}.${other} is no field of it`;
  return first([...Object.entries(must).map(([key, shape]) => () => shape(value[key], `${at}.${key}`)), ...Object.entries(more).map(([key, shape]) => () => (Object.hasOwn(value, key) ? shape(value[key], `${at}.${key}`) : undefined))]);
};

function first(looks: readonly (() => string | undefined)[]): string | undefined {
  for (const look of looks) {
    const wrong = look();
    if (wrong !== undefined) return wrong;
  }
  return undefined;
}

/** The same text for the same contents, whatever the order of the names. */
export const canonical = (value: unknown): string =>
  JSON.stringify(value, (_, v: unknown) => (object(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v));
