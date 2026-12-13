/**
 * Dev-server companion: keeps the Cetone Preprod swap solver running while
 * Vite is up, and exposes fill/status endpoints so the UI never asks the user
 * to run `just solver` by hand.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { Plugin, ViteDevServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const offChainDir = path.join(repoRoot, "off-chain");

function loadEnvFile(filePath: string): Record<string, string> {
  if (!existsSync(filePath)) return {};
  const out: Record<string, string> = {};
  for (const line of readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq < 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

function solverEnv(): NodeJS.ProcessEnv {
  const fromOff = loadEnvFile(path.join(offChainDir, ".env"));
  const fromRoot = loadEnvFile(path.join(repoRoot, ".env.local"));
  return {
    ...process.env,
    ...fromRoot,
    ...fromOff,
    BLOCKFROST_PROJECT_ID:
      fromOff.BLOCKFROST_PROJECT_ID ||
      fromRoot.VITE_BLOCKFROST_PROJECT_ID ||
      process.env.BLOCKFROST_PROJECT_ID ||
      process.env.VITE_BLOCKFROST_PROJECT_ID,
  };
}

async function resolveSolverAddress(
  env: NodeJS.ProcessEnv,
): Promise<string | null> {
  const mnemonic = env.SOLVER_MNEMONIC?.trim();
  if (!mnemonic) return null;
  try {
    const { MeshWallet } = await import("@meshsdk/core");
    const words = mnemonic.split(/\s+/).filter(Boolean);
    const wallet = new MeshWallet({
      networkId: 0,
      key: { type: "mnemonic", words },
    });
    await wallet.init();
    return await wallet.getChangeAddress();
  } catch {
    return null;
  }
}

function runSolverOnce(): Promise<{ ok: boolean; log: string }> {
  return new Promise((resolve) => {
    const child = spawn("npx", ["tsx", "scripts/solver.ts", "--once"], {
      cwd: offChainDir,
      env: solverEnv(),
      shell: process.platform === "win32",
    });
    let log = "";
    child.stdout?.on("data", (d) => {
      log += String(d);
    });
    child.stderr?.on("data", (d) => {
      log += String(d);
    });
    child.on("close", (code) => {
      resolve({ ok: code === 0, log });
    });
    child.on("error", (err) => {
      resolve({ ok: false, log: String(err) });
    });
  });
}

export function cetoneSolverPlugin(): Plugin {
  let watch: ChildProcess | null = null;
  let solverAddress: string | null = null;

  return {
    name: "cetone-solver",
    apply: "serve",
    configureServer(server: ViteDevServer) {
      const env = solverEnv();
      void resolveSolverAddress(env).then((addr) => {
        solverAddress = addr;
        if (addr) {
          console.log(`[cetone-solver] Market wallet: ${addr}`);
          console.log(
            `[cetone-solver] Claim tUSDM for fills at https://tusdm.moneta.global/`,
          );
        }
      });
      if (!env.BLOCKFROST_PROJECT_ID) {
        console.warn(
          "[cetone-solver] No BLOCKFROST_PROJECT_ID — solver not started. Set it in off-chain/.env",
        );
      } else {
        console.log(
          "[cetone-solver] Starting Preprod market solver (fills ADA→tUSDM orders)…",
        );
        watch = spawn("npx", ["tsx", "scripts/solver.ts"], {
          cwd: offChainDir,
          env,
          shell: process.platform === "win32",
          stdio: ["ignore", "pipe", "pipe"],
        });
        watch.stdout?.on("data", (d) => {
          const line = String(d).trimEnd();
          if (line) console.log(`[solver] ${line}`);
        });
        watch.stderr?.on("data", (d) => {
          const line = String(d).trimEnd();
          if (line) console.warn(`[solver] ${line}`);
        });
        watch.on("exit", (code, signal) => {
          console.warn(
            `[cetone-solver] Watcher exited (code=${code}, signal=${signal})`,
          );
          watch = null;
        });
      }

      const shutdown = () => {
        if (watch && !watch.killed) {
          watch.kill("SIGTERM");
          watch = null;
        }
      };
      process.once("exit", shutdown);
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
      server.httpServer?.once("close", shutdown);

      server.middlewares.use(async (req, res, next) => {
        const url = req.url?.split("?")[0] ?? "";
        if (url === "/api/solver/status" && req.method === "GET") {
          res.setHeader("Content-Type", "application/json");
          res.end(
            JSON.stringify({
              running: Boolean(watch && !watch.killed),
              faucet: "https://tusdm.moneta.global/",
              solverAddress,
            }),
          );
          return;
        }
        if (url === "/api/solver/fill" && req.method === "POST") {
          res.setHeader("Content-Type", "application/json");
          try {
            const result = await runSolverOnce();
            res.statusCode = result.ok ? 200 : 500;
            res.end(JSON.stringify(result));
          } catch (err) {
            res.statusCode = 500;
            res.end(
              JSON.stringify({
                ok: false,
                log: err instanceof Error ? err.message : String(err),
              }),
            );
          }
          return;
        }
        next();
      });
    },
  };
}
