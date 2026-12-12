/**
 * Minimal Node shims for MeshJS / blake2b-wasm in Chrome MV3.
 */
import { Buffer } from "buffer";

const proc = {
  env: { NODE_ENV: "production" },
  browser: true,
  version: "",
  versions: {},
  nextTick: (fn: (...args: unknown[]) => void, ...args: unknown[]) => {
    queueMicrotask(() => fn(...args));
  },
  cwd: () => "/",
  platform: "browser",
};

(globalThis as unknown as { process: typeof proc }).process = proc;
(globalThis as unknown as { Buffer: typeof Buffer }).Buffer = Buffer;

export {};
