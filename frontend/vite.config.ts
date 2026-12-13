import path from "node:path";
import { fileURLToPath } from "node:url";

import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";

import { cetoneSolverPlugin } from "./vite-cetone-solver";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const shimDir = path.resolve(
  __dirname,
  "node_modules/vite-plugin-node-polyfills/shims",
);

export default defineConfig({
  envDir: "..",
  plugins: [
    react(),
    nodePolyfills({
      include: ["buffer", "crypto", "stream", "util", "events", "process"],
      globals: { Buffer: true, process: true },
    }),
    cetoneSolverPlugin(),
  ],
  resolve: {
    alias: {
      "vite-plugin-node-polyfills/shims/buffer": path.join(shimDir, "buffer"),
      "vite-plugin-node-polyfills/shims/global": path.join(shimDir, "global"),
      "vite-plugin-node-polyfills/shims/process": path.join(shimDir, "process"),
    },
    dedupe: ["@meshsdk/core"],
  },
  server: {
    port: 4200,
    host: "localhost",
  },
});
