/**
 * Local offline topology of real PostgreSQL 17 processes on distinct loopback addresses
 * (e.g. 127.0.1.x for originals, 127.0.2.x for a second copy), exposing the same MemberExec
 * interface used against Virtax machines. Always stops every process it starts.
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ExecOptions, ExecResult } from "../../cli/src/types.ts";
import {
  MEMBERS,
  SERVERS,
  type MemberExec,
  type MemberName,
  type PgClusterSpec,
  type ServerName,
} from "./types.ts";

export const DEFAULT_PG_ROOT = resolve("../pg/root");

export interface LocalPgInstall {
  readonly root: string;
  readonly binDir: string;
  readonly libDir: string;
  readonly ldLibraryPath: string;
  readonly shareDir: string;
}

/** Locate unpacked PostgreSQL 17 binaries from PARALLAX_PG_ROOT (or default). Returns null if absent. */
export function findLocalPgRoot(): LocalPgInstall | null {
  const root = process.env.PARALLAX_PG_ROOT ?? DEFAULT_PG_ROOT;
  const binDir = join(root, "usr/lib/postgresql/17/bin");
  const libDir = join(root, "usr/lib/postgresql/17/lib");
  const ldLibraryPath = join(root, "usr/lib/x86_64-linux-gnu");
  const shareDir = join(root, "usr/share/postgresql/17");

  const required = [
    join(binDir, "postgres"),
    join(binDir, "initdb"),
    join(binDir, "psql"),
    join(binDir, "pg_basebackup"),
    join(binDir, "pg_ctl"),
    libDir,
    ldLibraryPath,
    shareDir,
  ];
  if (!required.every((p) => existsSync(p))) return null;
  return { root, binDir, libDir, ldLibraryPath, shareDir };
}

/** Pick a free ephemeral TCP port on loopback. */
export async function pickFreePort(host = "127.0.0.1"): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, host, () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close();
        reject(new Error("failed to acquire ephemeral port"));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function chooseShortTmpBase(): string {
  const sys = tmpdir();
  // Linux UNIX_PATH_MAX is 108 bytes; keep socket paths short.
  if (sys.length > 40 && existsSync("/tmp")) return "/tmp";
  return sys;
}

function killPidIfAlive(pid: number, signal: NodeJS.Signals): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
}

function readFirstLinePidSync(path: string): number | null {
  try {
    const first = readFileSync(path, "utf8").split("\n")[0]?.trim() ?? "";
    const pid = Number(first);
    return Number.isInteger(pid) && pid > 1 ? pid : null;
  } catch {
    return null;
  }
}

const activeTopologies = new Set<LocalTopology>();
let exitHookRegistered = false;

function registerExitCleanup(): void {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.on("exit", () => {
    for (const topo of activeTopologies) {
      topo.forceCleanupSync();
    }
  });
}

export interface LocalTopologyOptions {
  /** Third octet in 127.0.<subnet>.{1..4}. Default 1 (127.0.1.1..4). */
  readonly subnet?: number;
  /** Explicit port; defaults to a dynamically chosen free port. */
  readonly port?: number;
  /** Explicit unpacked PG installation; defaults to findLocalPgRoot(). */
  readonly pg?: LocalPgInstall;
}

export class LocalTopology {
  readonly pg: LocalPgInstall;
  readonly tmpDir: string;
  readonly port: number;
  readonly hosts: Readonly<Record<MemberName, string>>;
  readonly memberDirs: Readonly<Record<MemberName, string>>;
  readonly spec: PgClusterSpec;
  readonly exec: MemberExec;
  private stopped = false;

  private constructor(
    pg: LocalPgInstall,
    tmpDir: string,
    port: number,
    hosts: Readonly<Record<MemberName, string>>,
    memberDirs: Readonly<Record<MemberName, string>>,
  ) {
    this.pg = pg;
    this.tmpDir = tmpDir;
    this.port = port;
    this.hosts = hosts;
    this.memberDirs = memberDirs;

    const listenAddresses: Record<ServerName, string> = {
      "pg-1": hosts["pg-1"],
      "pg-2": hosts["pg-2"],
      "pg-3": hosts["pg-3"],
    };

    const baseEnv: Record<string, string> = {
      LD_LIBRARY_PATH: pg.ldLibraryPath,
      PATH: `${pg.binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    };

    this.spec = {
      hosts,
      allowedCidrs: ["127.0.0.0/8"],
      port,
      workDir: memberDirs,
      binDir: pg.binDir,
      // Not /dev/shm, which is small in a container, and where a killed server leaves its segments behind.
      initSettings: ["dynamic_shared_memory_type=mmap"],
      shareDir: pg.shareDir,
      libDir: pg.libDir,
      resolveHosts: hosts,
      listenAddresses,
      extraConf: [
        "dynamic_shared_memory_type = mmap",
        "shared_buffers = 16MB",
        "max_connections = 30",
      ],
      env: baseEnv,
    };

    this.exec = (member: MemberName, command: readonly string[], options?: ExecOptions): Promise<ExecResult> => {
      return this.runLocal(member, command, options);
    };
  }

  static async create(options?: LocalTopologyOptions): Promise<LocalTopology> {
    const pg = options?.pg ?? findLocalPgRoot();
    if (!pg) {
      throw new Error(`unpacked PostgreSQL 17 not found at ${process.env.PARALLAX_PG_ROOT ?? DEFAULT_PG_ROOT}`);
    }
    const subnet = options?.subnet ?? 1;
    if (!Number.isInteger(subnet) || subnet < 1 || subnet > 254) {
      throw new Error(`invalid loopback subnet octet: ${subnet}`);
    }
    const hosts: Record<MemberName, string> = {
      "pg-1": `127.0.${subnet}.1`,
      "pg-2": `127.0.${subnet}.2`,
      "pg-3": `127.0.${subnet}.3`,
      "client": `127.0.${subnet}.4`,
    };
    const port = options?.port ?? (await pickFreePort(hosts["pg-1"]));
    const tmpDir = await mkdtemp(join(chooseShortTmpBase(), "pgx-"));
    const memberDirs = {} as Record<MemberName, string>;
    for (const m of MEMBERS) {
      const dir = join(tmpDir, m);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      memberDirs[m] = dir;
    }

    const topo = new LocalTopology(pg, tmpDir, port, hosts, memberDirs);
    registerExitCleanup();
    activeTopologies.add(topo);
    return topo;
  }

  private runLocal(
    member: MemberName,
    command: readonly string[],
    options?: ExecOptions,
  ): Promise<ExecResult> {
    const [cmd, ...args] = command;
    if (!cmd) {
      return Promise.resolve({ code: 1, stdout: "", stderr: "empty command" });
    }
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      LD_LIBRARY_PATH: this.pg.ldLibraryPath,
      PATH: `${this.pg.binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      HOME: this.memberDirs[member],
      ...(options?.env ?? {}),
    };
    // Avoid stray ambient PGHOSTADDR interfering with Unix socket queries unless explicitly passed.
    if (!options?.env || !("PGHOSTADDR" in options.env)) {
      delete env.PGHOSTADDR;
    }

    return new Promise((resolve) => {
      const child = spawn(cmd, args, {
        cwd: this.memberDirs[member],
        env,
        stdio: [options?.input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
      });
      const outChunks: Buffer[] = [];
      const errChunks: Buffer[] = [];
      child.stdout?.on("data", (d: Buffer) => outChunks.push(d));
      child.stderr?.on("data", (d: Buffer) => errChunks.push(d));
      child.on("error", (err) => {
        resolve({ code: 127, stdout: Buffer.concat(outChunks).toString("utf8"), stderr: err.message });
      });
      child.on("close", (code) => {
        resolve({
          code: code ?? 1,
          stdout: Buffer.concat(outChunks).toString("utf8"),
          stderr: Buffer.concat(errChunks).toString("utf8"),
        });
      });
      if (options?.input !== undefined && child.stdin) {
        child.stdin.on("error", () => { /* ignore EPIPE if child exits early */ });
        child.stdin.end(options.input, "utf8");
      }
    });
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    activeTopologies.delete(this);

    // 1. Stop client workload processes.
    const wdir = join(this.memberDirs.client, "workload");
    for (const pidFile of [join(wdir, "writer.pid"), join(wdir, "idle.pid")]) {
      try {
        const raw = (await readFile(pidFile, "utf8")).trim();
        const pid = Number(raw);
        if (killPidIfAlive(pid, "SIGTERM")) {
          const deadline = performance.now() + 500;
          while (performance.now() < deadline && killPidIfAlive(pid, "SIGCONT")) {
            await new Promise((r) => setTimeout(r, 40));
          }
          killPidIfAlive(pid, "SIGKILL");
        }
      } catch { /* not running */ }
    }

    // 2. Stop PostgreSQL servers (replicas first, then primary).
    const reverseServers: readonly ServerName[] = ["pg-3", "pg-2", "pg-1"];
    await Promise.all(
      reverseServers.map(async (s) => {
        const dataDir = join(this.memberDirs[s], "data");
        const pidPath = join(dataDir, "postmaster.pid");
        if (!existsSync(pidPath)) return;
        await this.runLocal(s, [join(this.pg.binDir, "pg_ctl"), "-D", dataDir, "stop", "-m", "immediate"]);
        const pid = readFirstLinePidSync(pidPath);
        if (pid !== null) killPidIfAlive(pid, "SIGKILL");
      }),
    );

    // 3. Remove temp directory.
    await rm(this.tmpDir, { recursive: true, force: true }).catch(() => {});
  }

  forceCleanupSync(): void {
    if (this.stopped) return;
    this.stopped = true;
    const wdir = join(this.memberDirs.client, "workload");
    for (const f of [join(wdir, "writer.pid"), join(wdir, "idle.pid")]) {
      const pid = readFirstLinePidSync(f);
      if (pid !== null) killPidIfAlive(pid, "SIGKILL");
    }
    for (const s of SERVERS) {
      const pid = readFirstLinePidSync(join(this.memberDirs[s], "data", "postmaster.pid"));
      if (pid !== null) killPidIfAlive(pid, "SIGKILL");
    }
    try {
      rmSync(this.tmpDir, { recursive: true, force: true });
    } catch { /* best effort on exit */ }
  }
}
