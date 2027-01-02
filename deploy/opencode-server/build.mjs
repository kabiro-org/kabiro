import { Database } from "bun:sqlite";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const ROOT = process.cwd();
const NODE_MODULES = path.join(ROOT, "node_modules");
const DIST = path.join(ROOT, "dist");
const STAGING = path.join(ROOT, ".build-entries");
const aotOnlyIndex = process.argv.indexOf("--aot-only");
const aotOnlyLibc = aotOnlyIndex >= 0 ? process.argv[aotOnlyIndex + 1] : undefined;
const AOT_LIBC = aotOnlyLibc === "musl" ? "musl" : "glibc";
const AOT_OUT = path.join(ROOT, `opencode-server-${AOT_LIBC}.aot`);

const PROVIDER_SUBPATHS = [
  "providers/openai/responses",
  "providers/openai/chat",
  "providers/anthropic",
  "providers/deepseek",
  "providers/google",
];

const EXTERNAL_ROOTS = [
  "@parcel/watcher",
  "@opencode/pty",
  "@ff-labs/fff-bun",
  "@ff-labs/fff-node",
  "@lydell/node-pty",
  "@silvia-odwyer/photon-node",
  "bun-pty",
  "web-tree-sitter",
];

const EXTERNAL_SPECIFIERS = [
  "@parcel/watcher",
  "@parcel/watcher-*",
  "@opencode/pty",
  "@opencode/pty-*",
  "@ff-labs/fff-bun",
  "@ff-labs/fff-node",
  "@ff-labs/fff-bin-*",
  "@lydell/node-pty",
  "@lydell/node-pty-*",
  "@silvia-odwyer/photon-node",
  "bun-pty",
  "web-tree-sitter",
];

const AOT_EXTERNAL_FLAGS = [
  ...EXTERNAL_SPECIFIERS,
  "@anthropic-ai/claude-agent-sdk",
  "@openai/codex-sdk",
  "@google/gemini-cli-core",
  "@number0/iroh",
  "@number0/iroh-*",
  "playwright",
  "playwright-core",
  "electron",
  "fsevents",
].flatMap((spec) => ["--external", spec]);

const UNUSED_OPTIONAL_RE =
  /^(@anthropic-ai\/claude-agent-sdk|@openai\/codex-sdk|@google\/gemini-cli-core|@number0\/iroh(?:\/.*|-.*)?|playwright(?:-core)?|electron|fsevents)$/;

await rm(AOT_OUT, { force: true });

if (aotOnlyLibc) {
  const aotProc = spawn(
    process.execPath,
    [
      "compile",
      path.join(ROOT, "server.mjs"),
      "--no-compile-runtime",
      "--aot-allow-code-from-disk",
      "--outfile",
      AOT_OUT,
      ...AOT_EXTERNAL_FLAGS,
    ],
    { cwd: ROOT, stdio: "inherit" },
  );
  const aotCode = await new Promise((resolve) => aotProc.once("exit", resolve));
  if (aotCode !== 0) {
    throw new Error(
      `bun compile --no-compile-runtime (${AOT_LIBC}) failed with exit code ${aotCode}`,
    );
  }
  const probeDB = path.join(ROOT, `.probe-${AOT_LIBC}.db`);
  const seedPassword = "kabiro-build-seed-password";
  const child = spawn(process.execPath, ["--aot-program-file", AOT_OUT], {
    cwd: ROOT,
    env: {
      ...process.env,
      KABIRO_NATIVE_LIBC: AOT_LIBC,
      KABIRO_OPENCODE_CONFIG_DIR: path.join(ROOT, "config"),
      OPENCODE_DB: probeDB,
      OPENCODE_PASSWORD: seedPassword,
      OPENCODE_DISABLE_MODELS_FETCH: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += String(chunk);
  });
  const auth = `Basic ${Buffer.from(`opencode:${seedPassword}`).toString("base64")}`;
  const deadline = Date.now() + 20_000;
  let ready = false;
  while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
    try {
      const res = await fetch("http://127.0.0.1:4096/api/info", {
        headers: { authorization: auth },
      });
      if (res.ok) {
        ready = true;
        break;
      }
    } catch {}
    await Bun.sleep(20);
  }
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  await exited;
  await rm(probeDB, { force: true });
  await rm(`${probeDB}-wal`, { force: true });
  await rm(`${probeDB}-shm`, { force: true });
  if (!ready) {
    throw new Error(
      `AOT opencode-server (${AOT_LIBC}) failed build-time readiness proof:\n${stderr}`,
    );
  }
  console.log(`Built Bun 1.5 AOT opencode-server-${AOT_LIBC}.aot`);
  process.exit(0);
}

await rm(DIST, { recursive: true, force: true });
await rm(STAGING, { recursive: true, force: true });
await mkdir(STAGING, { recursive: true });

// 1. Bundle server.mjs + all 5 @opencode/ai/providers/* into a shared dist/ splitting graph
//    so dynamic provider imports resolve cleanly with zero unbundled pure-JS node_modules.
const providerEntryFiles = [];
for (const subpath of PROVIDER_SUBPATHS) {
  const safeName = `${subpath.replaceAll("/", "-")}.mjs`;
  const entryPath = path.join(STAGING, safeName);
  await writeFile(entryPath, `export * from "@opencode/ai/${subpath}";\n`);
  providerEntryFiles.push({ subpath, outFile: `${subpath.replaceAll("/", "-")}.js`, entryPath });
}

const result = await Bun.build({
  entrypoints: [path.join(ROOT, "server.mjs"), ...providerEntryFiles.map((e) => e.entryPath)],
  outdir: DIST,
  target: "bun",
  splitting: true,
  minify: { whitespace: true, syntax: true },
  external: EXTERNAL_SPECIFIERS,
  plugins: [
    {
      name: "kabiro-stub-unused-optional",
      setup(build) {
        build.onResolve({ filter: UNUSED_OPTIONAL_RE }, (args) => ({
          path: args.path,
          namespace: "kabiro-unused",
        }));
        build.onLoad({ filter: /.*/, namespace: "kabiro-unused" }, (args) => ({
          contents: `throw new Error(${JSON.stringify(`Optional package not installed in Kabiro runtime: ${args.path}`)});`,
          loader: "js",
        }));
      },
    },
  ],
});

await rm(STAGING, { recursive: true, force: true });
if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}

const serverOutput = result.outputs.find((o) => path.basename(o.path) === "server.js");
if (!serverOutput) throw new Error("Bun.build did not emit server.js");
const serverRelFromDist = path.relative(DIST, serverOutput.path);
if (serverRelFromDist !== "server.js") {
  await writeFile(
    path.join(DIST, "server.js"),
    `import ${JSON.stringify(`./${serverRelFromDist}`)};\n`,
  );
}

// 2. Compile server.mjs to ahead-of-time machine code (.aot) sharing the external Bun 1.5 runtime
//    (--no-compile-runtime) for ~270ms cold starts and ~42% lower RSS per Substrate Actor.
const aotProc = spawn(
  process.execPath,
  [
    "compile",
    path.join(ROOT, "server.mjs"),
    "--no-compile-runtime",
    "--aot-allow-code-from-disk",
    "--outfile",
    AOT_OUT,
    ...AOT_EXTERNAL_FLAGS,
  ],
  { cwd: ROOT, stdio: "inherit" },
);
const aotCode = await new Promise((resolve) => aotProc.once("exit", resolve));
if (aotCode !== 0) {
  throw new Error(`bun compile --no-compile-runtime failed with exit code ${aotCode}`);
}

// 3. Prune pure-JS packages already compiled/bundled, keeping only native addon packages.
const keep = new Set();
const queue = [...EXTERNAL_ROOTS];
while (queue.length > 0) {
  const pkg = queue.pop();
  if (!pkg || keep.has(pkg)) continue;
  const pkgDir = path.join(NODE_MODULES, pkg);
  if (!existsSync(pkgDir)) continue;
  keep.add(pkg);
  try {
    const manifest = JSON.parse(await readFile(path.join(pkgDir, "package.json"), "utf8"));
    for (const dep of [
      ...Object.keys(manifest.dependencies ?? {}),
      ...Object.keys(manifest.optionalDependencies ?? {}),
    ]) {
      if (!keep.has(dep)) queue.push(dep);
    }
  } catch {
    /* Binary-only package without dependencies. */
  }
}

for (const entry of await readdir(NODE_MODULES, { withFileTypes: true })) {
  const full = path.join(NODE_MODULES, entry.name);
  if (entry.name.startsWith("@")) {
    const subEntries = await readdir(full, { withFileTypes: true }).catch(() => []);
    for (const sub of subEntries) {
      const pkgName = `${entry.name}/${sub.name}`;
      if (!keep.has(pkgName)) {
        await rm(path.join(full, sub.name), { recursive: true, force: true });
      }
    }
    const remaining = await readdir(full).catch(() => []);
    if (remaining.length === 0) await rm(full, { recursive: true, force: true });
  } else if (!keep.has(entry.name)) {
    await rm(full, { recursive: true, force: true });
  }
}

// 4. Point @opencode/ai/providers/* via spec-compliant local ./ wrappers to the dist/ provider modules.
const aiDir = path.join(NODE_MODULES, "@opencode", "ai");
await mkdir(aiDir, { recursive: true });
const aiExports = {};
for (const { subpath, outFile } of providerEntryFiles) {
  const built = result.outputs.find((o) => path.basename(o.path) === outFile);
  if (!built) throw new Error(`Bun.build did not emit ${outFile}`);
  const wrapperRel = `./${subpath}.js`;
  const wrapperPath = path.join(aiDir, `${subpath}.js`);
  await mkdir(path.dirname(wrapperPath), { recursive: true });
  const targetRel = path.relative(path.dirname(wrapperPath), built.path).replaceAll(path.sep, "/");
  await writeFile(
    wrapperPath,
    `export * from ${JSON.stringify(targetRel.startsWith(".") ? targetRel : `./${targetRel}`)};\n`,
  );
  aiExports[`./${subpath}`] = { import: wrapperRel };
}
await writeFile(
  path.join(aiDir, "package.json"),
  JSON.stringify({ name: "@opencode/ai", type: "module", exports: aiExports }, null, 2),
);

const verifyProc = spawn(
  process.execPath,
  [
    "--config=/dev/null",
    "--no-env-file",
    "--no-install",
    "-e",
    `for (const sub of ${JSON.stringify(PROVIDER_SUBPATHS)}) {
      const mod = await import("@opencode/ai/" + sub);
      if (typeof mod.model !== "function") throw new Error("Missing model export: " + sub);
    }`,
  ],
  { cwd: ROOT, stdio: "inherit" },
);
const verifyCode = await new Promise((resolve) => verifyProc.once("exit", resolve));
if (verifyCode !== 0) {
  throw new Error(`Provider verification failed with exit code ${verifyCode}`);
}

// 5. Pre-seed template.db by booting the AOT artifact once (also proves AOT boots cleanly!).
const templateDB = path.join(ROOT, "template.db");
await rm(templateDB, { force: true });
await rm(`${templateDB}-wal`, { force: true });
await rm(`${templateDB}-shm`, { force: true });

const seedPassword = "kabiro-build-seed-password";
const child = spawn(process.execPath, ["--aot-program-file", AOT_OUT], {
  cwd: ROOT,
  env: {
    ...process.env,
    KABIRO_OPENCODE_CONFIG_DIR: path.join(ROOT, "config"),
    OPENCODE_DB: templateDB,
    OPENCODE_PASSWORD: seedPassword,
    OPENCODE_DISABLE_MODELS_FETCH: "1",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
const exited = new Promise((resolve) => child.once("exit", resolve));
let stderr = "";
child.stderr.on("data", (chunk) => {
  stderr += String(chunk);
});
const auth = `Basic ${Buffer.from(`opencode:${seedPassword}`).toString("base64")}`;
const deadline = Date.now() + 20_000;
let ready = false;
while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
  try {
    const res = await fetch("http://127.0.0.1:4096/api/info", {
      headers: { authorization: auth },
    });
    if (res.ok) {
      ready = true;
      break;
    }
  } catch {}
  await Bun.sleep(20);
}
if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
await exited;
if (!ready) {
  throw new Error(`AOT opencode-server failed build-time readiness proof:\n${stderr}`);
}
const db = new Database(templateDB);
db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
db.close();
await rm(`${templateDB}-wal`, { force: true });
await rm(`${templateDB}-shm`, { force: true });
console.log(
  `Built Bun 1.5 AOT opencode-server-glibc.aot + ${result.outputs.length} provider chunks + ${keep.size} native packages + template.db`,
);
