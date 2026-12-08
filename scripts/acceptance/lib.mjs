// Shared helpers for the #36 self-host/core acceptance orchestrator.
// Spins disposable PostgreSQL 16 + Mailpit containers, migrates, starts the
// production Nitro build, and records suite outcomes. No production secrets
// or child data — every credential is synthetic for this run.
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

export function gitRev() {
  try {
    return spawnSync("git", ["rev-parse", "HEAD"], {
      cwd: repoRoot,
      encoding: "utf8",
    }).stdout.trim();
  } catch {
    return "(git unavailable)";
  }
}

export function chromeVersion() {
  const result = spawnSync("google-chrome", ["--version"], { encoding: "utf8" });
  if (result.status === 0) return result.stdout.trim();
  const alt = spawnSync("chromium", ["--version"], { encoding: "utf8" });
  return alt.status === 0 ? alt.stdout.trim() : "unknown";
}

export function freePort() {
  return new Promise((resolvePort, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolvePort(port));
    });
  });
}

export function ensureDir(path) {
  mkdirSync(path, { recursive: true });
  return path;
}

export function writeJson(path, value) {
  ensureDir(dirname(path));
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function docker(args, opts = {}) {
  const result = spawnSync("docker", args, {
    encoding: opts.binary ? undefined : "utf8",
    cwd: repoRoot,
    ...opts,
  });
  return result;
}

export async function startPostgres({ namePrefix = "tb-accept" } = {}) {
  const name = `${namePrefix}-pg-${randomBytes(4).toString("hex")}`;
  const port = await freePort();
  const password = randomBytes(24).toString("hex");
  const user = "toddlebook";
  const database = "toddlebook";
  const run = docker([
    "run",
    "-d",
    "--rm",
    "--name",
    name,
    "-e",
    `POSTGRES_PASSWORD=${password}`,
    "-e",
    `POSTGRES_USER=${user}`,
    "-e",
    `POSTGRES_DB=${database}`,
    "-p",
    `127.0.0.1:${port}:5432`,
    "postgres:16",
  ]);
  if (run.status !== 0) {
    throw new Error(`postgres container failed to start: ${run.stderr || run.stdout}`);
  }
  const url = `postgres://${user}:${password}@127.0.0.1:${port}/${database}`;
  const started = Date.now();
  while (Date.now() - started < 60_000) {
    const ready = docker([
      "exec",
      name,
      "pg_isready",
      "-U",
      user,
      "-d",
      database,
    ]);
    if (ready.status === 0) break;
    await delay(500);
  }
  const version = docker(["exec", name, "psql", "-U", user, "-d", database, "-tAc", "SHOW server_version"]);
  return {
    name,
    port,
    url,
    version: (version.stdout || "").trim() || "16",
    stop: () => {
      docker(["stop", "-t", "2", name]);
    },
  };
}

export async function startMailpit({ namePrefix = "tb-accept" } = {}) {
  const name = `${namePrefix}-mail-${randomBytes(4).toString("hex")}`;
  const smtpPort = await freePort();
  const httpPort = await freePort();
  const run = docker([
    "run",
    "-d",
    "--rm",
    "--name",
    name,
    "-p",
    `127.0.0.1:${smtpPort}:1025`,
    "-p",
    `127.0.0.1:${httpPort}:8025`,
    "axllent/mailpit:latest",
  ]);
  if (run.status !== 0) {
    throw new Error(`mailpit container failed to start: ${run.stderr || run.stdout}`);
  }
  const started = Date.now();
  while (Date.now() - started < 30_000) {
    try {
      const response = await fetch(`http://127.0.0.1:${httpPort}/api/v1/info`);
      if (response.ok) break;
    } catch {
      // keep waiting
    }
    await delay(250);
  }
  return {
    name,
    smtpHost: "127.0.0.1",
    smtpPort: String(smtpPort),
    httpUrl: `http://127.0.0.1:${httpPort}`,
    stop: () => {
      docker(["stop", "-t", "1", name]);
    },
  };
}

export function migrateDatabase(databaseUrl) {
  const result = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "scripts/migrate.mjs"],
    {
      cwd: repoRoot,
      encoding: "utf8",
      env: { ...process.env, DATABASE_URL: databaseUrl },
    },
  );
  if (result.status !== 0) {
    throw new Error(
      `migrate failed (exit ${result.status}):\n${result.stdout}\n${result.stderr}`,
    );
  }
  return result.stdout;
}

export function ensureBuild() {
  if (existsSync(join(repoRoot, ".output/server/index.mjs"))) return false;
  const result = spawnSync("npm", ["run", "build"], {
    cwd: repoRoot,
    encoding: "utf8",
    env: process.env,
  });
  if (result.status !== 0) {
    throw new Error(`npm run build failed:\n${result.stdout}\n${result.stderr}`);
  }
  return true;
}

export async function startServer(env, { readyPath = "/healthz" } = {}) {
  const port = env.PORT ? Number(env.PORT) : await freePort();
  const child = spawn(process.execPath, [".output/server/index.mjs"], {
    cwd: repoRoot,
    env: {
      ...process.env,
      ...env,
      PORT: String(port),
      NODE_ENV: "production",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk.toString();
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  const started = Date.now();
  let lastError = null;
  while (Date.now() - started < 60_000) {
    if (child.exitCode !== null) {
      throw new Error(
        `server exited early (${child.exitCode}):\n${stdout}\n${stderr}`,
      );
    }
    try {
      const response = await fetch(`${baseUrl}${readyPath}`, { redirect: "manual" });
      if (response.status === 200 || response.status === 503) {
        return {
          port,
          baseUrl,
          child,
          stdout: () => stdout,
          stderr: () => stderr,
          stop: async () => {
            if (child.exitCode !== null) return;
            child.kill("SIGTERM");
            const deadline = Date.now() + 10_000;
            while (child.exitCode === null && Date.now() < deadline) {
              await delay(100);
            }
            if (child.exitCode === null) child.kill("SIGKILL");
          },
        };
      }
    } catch (error) {
      lastError = error;
    }
    await delay(200);
  }
  child.kill("SIGKILL");
  throw new Error(`server did not become reachable: ${lastError?.message ?? "timeout"}\n${stdout}\n${stderr}`);
}

export function runNodeScript(scriptPath, args, env = {}) {
  const started = Date.now();
  const result = spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
  return {
    script: scriptPath,
    args,
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    durationMs: Date.now() - started,
    pass: (result.status ?? 1) === 0,
  };
}

export function authSecret() {
  return randomBytes(48).toString("base64");
}
