import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.join(__dirname, "dist");
mkdirSync(distDir, { recursive: true });

copyFileSync(path.join(__dirname, "manifest.json"), path.join(distDir, "manifest.json"));
copyFileSync(path.join(__dirname, "popup.html"), path.join(distDir, "popup.html"));

/** Bake Preprod Blockfrost key from env / sibling .env files (same as the web app). */
function loadBlockfrostKey() {
  const fromEnv = (
    process.env.CETONE_BLOCKFROST_PROJECT_ID ||
    process.env.VITE_BLOCKFROST_PROJECT_ID ||
    process.env.BLOCKFROST_PROJECT_ID ||
    ""
  ).trim();
  if (fromEnv && !/YourProjectIdHere/i.test(fromEnv)) return fromEnv;

  for (const rel of ["../.env.local", "../.env", "../off-chain/.env"]) {
    const file = path.join(__dirname, rel);
    if (!existsSync(file)) continue;
    const text = readFileSync(file, "utf8");
    for (const key of [
      "VITE_BLOCKFROST_PROJECT_ID",
      "BLOCKFROST_PROJECT_ID",
      "CETONE_BLOCKFROST_PROJECT_ID",
    ]) {
      const match = text.match(new RegExp(`^${key}=(.+)$`, "m"));
      if (!match?.[1]) continue;
      const value = match[1].trim().replace(/^["']|["']$/g, "");
      if (value && !/YourProjectIdHere/i.test(value)) return value;
    }
  }
  return "";
}

const bakedBlockfrostKey = loadBlockfrostKey();
if (bakedBlockfrostKey) {
  console.log(`Blockfrost Preprod key baked into extension (${bakedBlockfrostKey.length} chars)`);
} else {
  console.warn(
    "No Blockfrost key found. Set VITE_BLOCKFROST_PROJECT_ID in ../.env.local or CETONE_BLOCKFROST_PROJECT_ID.",
  );
}

/** Minimal Node builtin shims for MeshJS in Chrome MV3 service worker. */
const nodeShimsPlugin = {
  name: "node-shims",
  setup(build) {
    build.onResolve({ filter: /^(crypto|node:crypto)$/ }, () => ({
      path: "crypto",
      namespace: "cetone-shim",
    }));
    build.onResolve({ filter: /^(stream|node:stream|vm|util|events|fs|path|os)$/ }, (args) => ({
      path: args.path,
      namespace: "cetone-shim",
    }));
    build.onLoad({ filter: /^crypto$/, namespace: "cetone-shim" }, () => ({
      resolveDir: __dirname,
      contents: `
        import { pbkdf2 } from "@noble/hashes/pbkdf2";
        import { sha256, sha512 } from "@noble/hashes/sha2";
        export function randomBytes(n) {
          const b = new Uint8Array(n);
          globalThis.crypto.getRandomValues(b);
          return globalThis.Buffer ? globalThis.Buffer.from(b) : b;
        }
        export function pbkdf2Sync(password, salt, iterations, keylen, digest = "sha512") {
          const hash = String(digest).toLowerCase().includes("256") ? sha256 : sha512;
          const out = pbkdf2(hash, password, salt, { c: iterations, dkLen: keylen });
          return globalThis.Buffer ? globalThis.Buffer.from(out) : out;
        }
        export default { randomBytes, pbkdf2Sync, webcrypto: globalThis.crypto };
      `,
      loader: "js",
    }));
    build.onLoad({ filter: /.*/, namespace: "cetone-shim" }, () => ({
      contents: `
        export class Transform {}
        export class Readable {}
        export class Writable {}
        export class Duplex {}
        export class PassThrough {}
        export class EventEmitter { on(){} off(){} emit(){} }
        export default { Transform, Readable, Writable, Duplex, PassThrough, EventEmitter };
      `,
      loader: "js",
    }));
  },
};

const common = {
  bundle: true,
  sourcemap: false,
  target: "chrome120",
  define: {
    global: "globalThis",
    "process.env.NODE_ENV": '"production"',
    __CETONE_BF_KEY__: JSON.stringify(bakedBlockfrostKey),
  },
};

const workerInject = [path.join(__dirname, "src/node-shims.ts")];

// 1. Inpage CIP-30 script (MAIN world, zero secrets)
await esbuild.build({
  ...common,
  entryPoints: [path.join(__dirname, "src/inpage.ts")],
  outfile: path.join(distDir, "inpage.js"),
  format: "iife",
});

// 2. Content script bridge (ISOLATED world)
await esbuild.build({
  ...common,
  entryPoints: [path.join(__dirname, "src/content.ts")],
  outfile: path.join(distDir, "content.js"),
  format: "iife",
});

// 3. Background service worker (holds unlocked Everyday wallet in memory)
await esbuild.build({
  ...common,
  entryPoints: [path.join(__dirname, "src/background.ts")],
  outfile: path.join(distDir, "background.js"),
  format: "esm",
  inject: workerInject,
  platform: "browser",
  plugins: [nodeShimsPlugin],
  banner: {
    js: `globalThis.process=globalThis.process||{env:{NODE_ENV:"production"},browser:true,version:"",versions:{},nextTick:(f,...a)=>queueMicrotask(()=>f(...a)),cwd:()=>"/",platform:"browser"};var process=globalThis.process;`,
  },
});

// 4. Popup UI (restore with CTN1- recovery code, unlock/lock, approve connect/sign)
await esbuild.build({
  ...common,
  entryPoints: [path.join(__dirname, "src/popup.ts")],
  outfile: path.join(distDir, "popup.js"),
  format: "esm",
  inject: workerInject,
  platform: "browser",
  plugins: [nodeShimsPlugin],
  banner: {
    js: `globalThis.process=globalThis.process||{env:{NODE_ENV:"production"},browser:true,version:"",versions:{},nextTick:(f,...a)=>queueMicrotask(()=>f(...a)),cwd:()=>"/",platform:"browser"};var process=globalThis.process;`,
  },
});

console.log("Built Cetone Chrome extension -> extension/dist");
