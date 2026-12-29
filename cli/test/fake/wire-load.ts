// The adapter under test: PARALLAX_CLOUD, a module path, or the real one.
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Cloud } from "../../src/types.ts";

const path = () => (process.env["PARALLAX_CLOUD"] ? resolve(process.env["PARALLAX_CLOUD"]) : fileURLToPath(new URL("../../src/cloud.ts", import.meta.url)));
export const missingCloud = () => (existsSync(path()) ? false : `no adapter at ${path()}`);
export async function loadCloud(): Promise<(options?: { endpoint?: string; apiKey?: string }) => Promise<Cloud>> {
  return (await import(pathToFileURL(path()).href) as { virtaxCloud: (options?: object) => Promise<Cloud> }).virtaxCloud;
}
