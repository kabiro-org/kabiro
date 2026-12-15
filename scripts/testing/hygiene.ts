import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type ts from "typescript";
import * as ast from "./hygiene-ast";
import { heavyUnitFiles, laneExceptionSets } from "./lanes";

export * from "./hygiene-ast";

const root = resolve(import.meta.dir, "../..");
const isTestOrGen = (f: string) =>
  /\.(?:test|spec)\.[cm]?tsx?$/.test(f) ||
  f.endsWith(".generated.ts") ||
  f.endsWith("routeTree.gen.ts");

const backendPlaywrightIntegrationFiles = new Set([
  "test/integration/forge-access.test.ts",
  "test/integration/starter-preview-auth.test.ts",
]);
const allowedBrowserIntervalFiles = new Set([
  "apps/kabiro/src/platform/access/fresh-authentication.tsx",
  "apps/kabiro/src/planning/knowledge/workspace-generation.tsx",
  "apps/kabiro/src/app/ui/wait-elapsed.ts",
  "apps/kabiro/src/integrations/voice/voice-recorder.ts",
]);
const browserGatewayRootExecFiles = new Set([
  "services/runtime-connector/internal/browser/browser_recording.go",
  "services/runtime-connector/internal/browser/native_browser_gateway.go",
  "services/runtime-connector/internal/browser/native_browser_worker.go",
]);
const allowedAppRootFiles = new Set([
  "client.tsx",
  "router.tsx",
  "server.ts",
  "start-server.ts",
  "start.ts",
]);

const MAX_NATIVE_SQL_LINES = 23;
const MAX_PG_TRIGGERS = 1;
const MAX_TINY_PROD_FILES = 28;
const MAX_FEATURE_DIR_FILES = 34;
const MAX_TEST_FIXTURE_FILES = 24;
const MAX_INTEGRATION_TEST_FILES = 75;
const MAX_UNIT_TEST_FILES = 80;
const MAX_CREATE_EFFECT = 15;
const MAX_CREATE_CHANGE_EFFECT = 59;
const MAX_FOR_UPDATE_LOCKS = 39;
const MAX_FOR_SHARE_LOCKS = 11;
const MAX_ADVISORY_LOCKS = 5;

const REMOVED_SCHEMA_JSONB_COLUMNS = [
  "staging_promotions",
  "delivery_approvals",
  "responsibility_events",
  "provision_resources",
  "spending_cap",
  "replay_cursors",
  "active_event_ids",
  "learning_review_requests",
];
const REMOVED_RUNTIME_ATTEMPT_STATES = [
  "provisioning",
  "create-intended",
  "pausing",
  "resuming",
  "stopping",
];

type FileEntry = { file: string; source: string; clean: string };

async function loadGlob(pattern: string, cwd = root): Promise<string[]> {
  const out: string[] = [];
  for await (const f of new Bun.Glob(pattern).scan({ cwd })) out.push(f);
  return out;
}

function runSolidStartAstRules(
  file: string,
  source: string,
  syntax: () => ts.SourceFile,
  violations: string[],
) {
  for (const fn of [
    ast.findOneShotSolidEffectViolations,
    ast.findUnmemoizedSolidEffectViolations,
    ast.findSolidLegacyApiViolations,
    ast.findSolidPropsDestructuringViolations,
    ast.findObjectKeyedShowViolations,
    ast.findRawServerCallReadInEffectViolations,
    ast.findRawServerEndpointFetchViolations,
  ])
    violations.push(...fn(file, source, syntax));
  if (
    file.startsWith("apps/kabiro/src/platform/server-functions/") ||
    file.startsWith("templates/starter-app/src/server-functions/")
  )
    violations.push(...ast.findServerFunctionValidatorViolations(file, source, syntax));
}

export function findGoNumCPUViolations(file: string, source: string): string[] {
  return file.startsWith("services/runtime-connector/") &&
    /\bruntime\.NumCPU\s*\(/.test(ast.stripComments(source))
    ? [
        `${file}: runtime.NumCPU() is forbidden under services/runtime-connector/ — actor containers must respect cgroup CPU quotas, not host CPU counts`,
      ]
    : [];
}

function checkStaleLanesEntries(violations: string[]) {
  for (const { name, suffix, entries } of laneExceptionSets)
    for (const item of entries)
      if (!existsSync(resolve(root, "test/integration", `${item}${suffix}`)))
        violations.push(`stale scripts/testing/lanes.ts entry in ${name}: ${item}`);
  for (const file of heavyUnitFiles)
    if (!existsSync(resolve(root, file)))
      violations.push(`stale scripts/testing/lanes.ts entry in heavyUnitFiles: ${file}`);
}

async function checkUnitTestContracts(violations: string[]) {
  const files = (
    await Promise.all(
      [
        "apps/**/*.test.{ts,tsx}",
        "packages/**/*.test.{ts,tsx}",
        "scripts/**/*.test.ts",
        "test/support/**/*.test.ts",
      ].map((p) => loadGlob(p)),
    )
  ).flat();
  if (!files.length) return void violations.push("unit test contract check scanned 0 test files");
  await Promise.all(
    files.map(async (file) =>
      violations.push(
        ...ast.findTestContractViolations(file, await readFile(resolve(root, file), "utf8")),
      ),
    ),
  );
}

async function checkI18nLocales(appFiles: readonly FileEntry[], violations: string[]) {
  const localeDir = resolve(root, "apps/kabiro/src/app/i18n/locales");
  const enFiles = [...new Bun.Glob("en/*.ts").scanSync({ cwd: localeDir })]
    .filter((f) => f !== "en/index.ts")
    .sort();
  const deFiles = new Set(
    [...new Bun.Glob("de/*.ts").scanSync({ cwd: localeDir })].filter((f) => f !== "de/index.ts"),
  );
  if (!enFiles.length) return void violations.push("i18n check found 0 English locale files");
  const corpus = appFiles
    .filter((e) => !e.file.includes("i18n/locales/"))
    .map((e) => e.clean)
    .join("\n");
  for (const deRel of deFiles)
    if (!enFiles.includes(deRel.replace(/^de\//, "en/")))
      violations.push(`orphan German locale file without English counterpart: ${deRel}`);
  const keySet = (src: string) =>
    new Set([...src.matchAll(/^\s{2}([a-zA-Z0-9_]+)\s*:/gm)].map((m) => m[1] ?? ""));
  for (const rel of enFiles) {
    const ns = rel.slice(3, -3);
    const deRel = rel.replace(/^en\//, "de/");
    const dePath = resolve(localeDir, deRel);
    if (!existsSync(dePath)) {
      violations.push(`missing German locale file for ${rel}`);
      continue;
    }
    const [enKeys, deKeys] = [
      keySet(await readFile(resolve(localeDir, rel), "utf8")),
      keySet(await readFile(dePath, "utf8")),
    ];
    for (const key of enKeys) {
      if (!deKeys.has(key)) violations.push(`i18n key missing in ${deRel}: ${key}`);
      const q = `${ns}.${key}`;
      if (
        key &&
        !corpus.includes(`"${q}"`) &&
        !corpus.includes(`'${q}'`) &&
        !corpus.includes(`\`${q}\``)
      )
        violations.push(`unused i18n key in ${rel}: ${q}`);
    }
    for (const key of deKeys)
      if (!enKeys.has(key)) violations.push(`extra i18n key in ${deRel} not in ${rel}: ${key}`);
  }
}

async function checkCSSHygiene(appFiles: readonly FileEntry[], violations: string[]) {
  const cssFiles = await loadGlob("apps/kabiro/src/**/*.css");
  const cssEntries: FileEntry[] = await Promise.all(
    cssFiles.map(async (file) => {
      const source = await readFile(resolve(root, file), "utf8");
      return { file, source, clean: ast.stripComments(source) };
    }),
  );
  const all = [...appFiles, ...cssEntries];
  const tokensCSS =
    cssEntries.find((e) => e.file === "apps/kabiro/src/app/styles/tokens.css")?.clean ?? "";
  const declared = new Set<string>();
  const deps = new Map<string, Set<string>>();
  for (const m of tokensCSS.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)) {
    const name = m[1];
    if (!name) continue;
    declared.add(name);
    const set = deps.get(name) ?? new Set<string>();
    deps.set(name, set);
    for (const r of (m[2] ?? "").matchAll(/var\(\s*(--[a-z0-9-]+)/g)) if (r[1]) set.add(r[1]);
  }
  const used = new Set<string>();
  for (const e of all) {
    if (e.file === "apps/kabiro/src/app/styles/tokens.css") continue;
    for (const m of e.clean.matchAll(/--[a-z0-9-]+/g)) if (m[0]) used.add(m[0]);
  }
  const reachable = new Set(used);
  const queue = [...used];
  for (let i = 0; i < queue.length; i++)
    for (const dep of deps.get(queue[i] ?? "") ?? [])
      if (!reachable.has(dep)) {
        reachable.add(dep);
        queue.push(dep);
      }
  for (const token of declared)
    if (!reachable.has(token))
      violations.push(`unused CSS custom property in tokens.css: ${token}`);

  const styleCSS =
    cssEntries.find((e) => e.file === "apps/kabiro/src/app/styles/style.css")?.clean ?? "";
  if (!/@import\s+["']\.\.\/ui\/controls\.css["']/.test(styleCSS))
    violations.push("apps/kabiro/src/app/styles/style.css must import ../ui/controls.css");
  for (const e of all)
    if (
      e.file !== "apps/kabiro/src/app/styles/style.css" &&
      /(?:@import|from|import)\s+["'][^"']*ui\/controls\.css["']/.test(e.clean)
    )
      violations.push(
        `ui/controls.css must only be imported once by apps/kabiro/src/app/styles/style.css (found in ${e.file})`,
      );
}

const isBrowserAppFile = (f: string) =>
  !f.endsWith("/worker-state.ts") &&
  (f.endsWith(".tsx") ||
    /^apps\/kabiro\/src\/(?:app\/(?:ui|desktop|navigation|realtime)|shared)\//.test(f) ||
    /(?:-state|-client|\/client|\/voice-recorder)\.ts$/.test(f));

function checkSingleAppFile(
  e: FileEntry,
  syntax: () => ts.SourceFile,
  violations: string[],
  browserIntervals: Set<string>,
) {
  const { file, source, clean } = e;
  runSolidStartAstRules(file, source, syntax, violations);
  violations.push(...ast.findMissingStaleCacheKeyViolations(file, source, syntax));
  violations.push(...ast.findUnboundedFormDataViolations(file, source));
  violations.push(...ast.findUnsafeTokenCompareViolations(file, source));
  violations.push(...ast.findLifecycleTimerSprawlViolations(file, source));
  violations.push(...ast.findStudioMainPreviewSecretViolations(file, source));
  violations.push(...ast.findSandboxedCspImgBeaconViolations(file, source));
  violations.push(...ast.findControllerModuleMutableCollectionViolations(file, source, syntax));
  if (file.startsWith("apps/kabiro/src/platform/server-functions/"))
    violations.push(...ast.findFreshWriteAuthViolations(file, source, syntax));
  violations.push(...ast.findDuplicateBoundedCommandViolations(file, source));
  if (
    !file.startsWith("apps/kabiro/src/app/realtime/") &&
    /\bfunction\s+createReadChannel\s*\(/.test(clean)
  )
    violations.push(
      `duplicate createReadChannel helper forbidden (use createLiveQuery from app/realtime/reads): ${file}`,
    );
  if (/-api\.ts$/.test(file))
    violations.push(`*-api.ts sub-barrel forbidden (use a single api.ts per feature): ${file}`);
  if (
    /^apps\/kabiro\/src\/[^/]+\/[^/]+\/controller[^/]*\.ts$/.test(file) &&
    /\bcreateForgejoClient\s*\(/.test(clean)
  )
    violations.push(
      `controller must receive shared Forgejo client from server wiring instead of calling createForgejoClient(): ${file}`,
    );
  if (file.endsWith(".tsx") && !file.startsWith("apps/kabiro/src/app/ui/")) {
    if (ast.hasRawTextInputElement(source))
      violations.push(
        `raw <input> text/search control forbidden (use Input from apps/kabiro/src/app/ui/input): ${file}`,
      );
    if (ast.hasRawSelectElement(source))
      violations.push(`raw <select> forbidden (use Kabiro's Select/ChoiceSelect wrapper): ${file}`);
    if (ast.hasRawTextareaElement(source))
      violations.push(
        `raw <textarea> forbidden (use Textarea from apps/kabiro/src/app/ui/input): ${file}`,
      );
    if (ast.hasControlledInputOnInput(source))
      violations.push(
        `wrapped <Input>/<Textarea> must use onValueChange instead of onInput (prevents @ui-sdk/solid keepControlled reset): ${file}`,
      );
  }
  if (isBrowserAppFile(file)) {
    violations.push(...ast.findClientPollingLoopViolations(file, source, syntax));
    if (/\bsetInterval\s*\(/.test(clean)) browserIntervals.add(file);
  }
}

function checkProductTSAndRatchets(prodFiles: readonly FileEntry[], violations: string[]) {
  const browserIntervals = new Set<string>();
  const transitions: Array<{ file: string; name: string }> = [];
  const featureDirCounts = new Map<string, number>();
  let [tinyProdFiles, createEffects, createChangeEffects, forUpdates, forShares, advisoryLocks] = [
    0, 0, 0, 0, 0, 0,
  ];

  for (const e of prodFiles) {
    const { file, source, clean } = e;
    let parsed: ts.SourceFile | undefined;
    const syntax = () => (parsed ??= ast.parseTypeScriptSource(file, source));

    for (const m of clean.matchAll(/\b(?:export\s+)?const\s+([A-Z0-9_]+_TRANSITIONS)\b/g))
      if (m[1]) transitions.push({ file, name: m[1] });
    violations.push(...ast.findSuppressionViolations(file, source));
    violations.push(...ast.findAdvisoryLock32BitViolations(file, source));
    violations.push(...ast.findStage2CompatibilityShimViolations(file, source));
    if (/\bsql\.unsafe\s*\(/.test(clean))
      violations.push(
        `sql.unsafe() is forbidden in production code (use parameterized SQL): ${file}`,
      );
    forUpdates +=
      source.match(/FOR\s+(?:NO\s+KEY\s+)?UPDATE|\.for\(\s*"(?:no key )?update"/g)?.length ?? 0;
    forShares += source.match(/FOR\s+(?:KEY\s+)?SHARE|\.for\(\s*"(?:key )?share"/g)?.length ?? 0;
    advisoryLocks += clean.match(/\bpg_advisory_(?:xact_)?lock\b/g)?.length ?? 0;

    if (!file.includes("i18n/locales/")) {
      const lines = source.split("\n").length;
      if (lines > ast.MAX_TS_FILE_LINES)
        violations.push(`TS/TSX file LOC exceeds ${ast.MAX_TS_FILE_LINES} (${lines}): ${file}`);
    }
    const exemptTiny =
      file.endsWith(".d.ts") ||
      file.endsWith("/api.ts") ||
      file.endsWith("/client.ts") ||
      file.startsWith("apps/kabiro/src/routes/") ||
      file === "packages/db/src/schema/namespaces.ts";
    if (!exemptTiny && source.trimEnd().split("\n").length < 25) tinyProdFiles += 1;

    if (file.startsWith("apps/kabiro/src/")) {
      const fm = /^apps\/kabiro\/src\/([^/]+\/[^/]+)\//.exec(file);
      if (fm?.[1]) featureDirCounts.set(fm[1], (featureDirCounts.get(fm[1]) ?? 0) + 1);
      checkSingleAppFile(e, syntax, violations, browserIntervals);
      createEffects += source.match(/\bcreateEffect\s*\(/g)?.length ?? 0;
      createChangeEffects += source.match(/\bcreateChangeEffect\s*\(/g)?.length ?? 0;
      if (/\bfirst(?:Scope|Active|Busy)\b/.test(source))
        violations.push(
          `${file}: manual firstScope/firstActive/firstBusy effect guard is banned — use createSettingsDraftStore or derived signals`,
        );
      if (/createMemo\([^)]*\\0/.test(source))
        violations.push(
          `${file}: null-byte \\0 string-concat createMemo hack is banned — use typed tuples or createStore`,
        );
      if (
        file.startsWith("apps/kabiro/src/coding/runtime/") &&
        !file.startsWith("apps/kabiro/src/coding/runtime/hub")
      )
        for (const state of REMOVED_RUNTIME_ATTEMPT_STATES)
          if (new RegExp(`["']${state}["']`).test(source))
            violations.push(
              `${file}: removed RuntimeAttemptState "${state}" is banned in coding/runtime`,
            );
    }
  }

  for (const { file, name } of transitions) {
    const re = new RegExp(`\\b${name}\\b`, "g");
    const refs = prodFiles.reduce((n, f) => n + (f.clean.match(re)?.length ?? 0), 0);
    if (refs <= 1) violations.push(`write-only transitions table in ${file}: ${name}`);
  }
  for (const file of browserIntervals)
    if (!allowedBrowserIntervalFiles.has(file))
      violations.push(`browser setInterval polling forbidden (use SSE or DOM observers): ${file}`);
  for (const allowed of allowedBrowserIntervalFiles)
    if (!existsSync(resolve(root, allowed)))
      violations.push(`stale allowedBrowserIntervalFiles entry in hygiene.ts: ${allowed}`);
  if (tinyProdFiles > MAX_TINY_PROD_FILES)
    violations.push(
      `tiny prod TS/TSX files (<25 LOC) exceed anti-shredding ratchet ${MAX_TINY_PROD_FILES} (${tinyProdFiles}) — inline tiny pass-through helpers into their owning module`,
    );
  for (const [feature, count] of [...featureDirCounts.entries()].sort())
    if (count > MAX_FEATURE_DIR_FILES)
      violations.push(
        `feature directory apps/kabiro/src/${feature} exceeds ${MAX_FEATURE_DIR_FILES} prod files (${count})`,
      );
  if (createEffects > MAX_CREATE_EFFECT)
    violations.push(
      `apps/kabiro/src createEffect() count exceeds ratchet ${MAX_CREATE_EFFECT} (${createEffects}) — prefer createMemo, derived signals, createStore, or onSettled`,
    );
  if (createChangeEffects > MAX_CREATE_CHANGE_EFFECT)
    violations.push(
      `apps/kabiro/src createChangeEffect() count exceeds ratchet ${MAX_CREATE_CHANGE_EFFECT} (${createChangeEffects}) — prefer derived signals, createStore, or event handlers`,
    );
  if (forUpdates > MAX_FOR_UPDATE_LOCKS)
    violations.push(
      `prod FOR UPDATE lock count exceeds ratchet ${MAX_FOR_UPDATE_LOCKS} (${forUpdates}) — authorize once at command boundaries and rely on atomic CAS/unique constraints`,
    );
  if (forShares > MAX_FOR_SHARE_LOCKS)
    violations.push(
      `prod FOR SHARE lock count exceeds ratchet ${MAX_FOR_SHARE_LOCKS} (${forShares}) — authorize once at command boundaries without redundant row share locks`,
    );
  if (advisoryLocks > MAX_ADVISORY_LOCKS)
    violations.push(
      `prod pg_advisory_*lock count exceeds ratchet ${MAX_ADVISORY_LOCKS} (${advisoryLocks}) — avoid coarse advisory serialization locks`,
    );
}

async function checkStarterAndGoAndDocker(violations: string[]) {
  const starterFiles = (await loadGlob("templates/starter-app/src/**/*.{ts,tsx}")).filter(
    (f) => !isTestOrGen(f),
  );
  if (!starterFiles.length)
    violations.push("starter Solid 2.0 + TanStack Start hygiene check scanned 0 files");
  await Promise.all(
    starterFiles.map(async (file) => {
      const source = await readFile(resolve(root, file), "utf8");
      let parsed: ts.SourceFile | undefined;
      runSolidStartAstRules(
        file,
        source,
        () => (parsed ??= ast.parseTypeScriptSource(file, source)),
        violations,
      );
    }),
  );
  for (const file of await loadGlob("services/**/*.go")) {
    if (file.endsWith("_test.go")) continue;
    const source = await readFile(resolve(root, file), "utf8");
    const lines = source.split("\n").length;
    if (lines > ast.MAX_GO_FILE_LINES)
      violations.push(`Go file LOC exceeds ${ast.MAX_GO_FILE_LINES} (${lines}): ${file}`);
    if (browserGatewayRootExecFiles.has(file))
      violations.push(...ast.findBrowserGatewayRootExecViolations(file, source));
    violations.push(...ast.findGoPrivilegeHardeningViolations(file, source));
    violations.push(...findGoNumCPUViolations(file, source));
  }
  for (const file of [
    ...(await loadGlob("deploy/theia-ide/kabiro-ide-extension/src/**/*.ts")),
    "test/fixtures/substrate.ts",
  ]) {
    const source = await readFile(resolve(root, file), "utf8");
    for (const state of ["create-intended", "pausing", "resuming", "pause-uncertain"])
      if (new RegExp(`["']${state}["']`).test(source))
        violations.push(`${file}: removed RuntimeAttemptState "${state}" is banned`);
  }
  const dockerfiles = await loadGlob("deploy/**/Dockerfile");
  if (!dockerfiles.length) violations.push("Dockerfile pinning check scanned 0 Dockerfiles");
  for (const file of dockerfiles)
    violations.push(
      ...ast.findUnpinnedDockerfileFromViolations(
        file,
        await readFile(resolve(root, file), "utf8"),
      ),
    );
}

async function checkTestAndConfigAndDbBoundaries(violations: string[]) {
  for (const file of await loadGlob("test/fixtures/**/*.{test,spec}.ts"))
    violations.push(`unit tests for test fixtures/harnesses are forbidden: ${file}`);
  const [fixtures, integrations, unitApps, unitPkgs, specs] = await Promise.all([
    loadGlob("test/fixtures/*.ts"),
    loadGlob("test/integration/**/*.test.ts"),
    loadGlob("apps/**/*.test.{ts,tsx}"),
    loadGlob("packages/**/*.test.{ts,tsx}"),
    loadGlob("test/browser/**/*.spec.ts"),
  ]);
  if (fixtures.length > MAX_TEST_FIXTURE_FILES)
    violations.push(
      `test/fixtures/*.ts count exceeds ratchet ${MAX_TEST_FIXTURE_FILES} (${fixtures.length}) — reuse or extend existing fixture modules`,
    );
  if (integrations.length > MAX_INTEGRATION_TEST_FILES)
    violations.push(
      `test/integration/**/*.test.ts count exceeds ratchet ${MAX_INTEGRATION_TEST_FILES} (${integrations.length}) — extend existing domain suites with test.each tables instead of per-PR test files`,
    );
  const unitCount = unitApps.length + unitPkgs.length;
  if (unitCount > MAX_UNIT_TEST_FILES)
    violations.push(
      `unit test file count (apps/**/*.test.{ts,tsx}, packages/**/*.test.{ts,tsx}) exceeds ratchet ${MAX_UNIT_TEST_FILES} (${unitCount}) — extend existing suites with test.each tables`,
    );

  const foundPlaywright = new Set<string>();
  for (const file of integrations) {
    const source = await readFile(resolve(root, file), "utf8");
    violations.push(...ast.findUnusedProcStartViolations(file, source));
    const clean = ast.stripComments(source);
    if (/from\s+["'](?:@playwright\/test|playwright)["']/.test(clean)) {
      foundPlaywright.add(file);
      if (!backendPlaywrightIntegrationFiles.has(file))
        violations.push(
          `browser tests belong in test/browser/*.spec.ts, not test/integration/: ${file}`,
        );
    }
    if (/\.setContent\s*\(|data:text\/html/.test(clean))
      violations.push(`synthetic HTML harness forbidden in test/integration/: ${file}`);
  }
  for (const entry of backendPlaywrightIntegrationFiles)
    if (!foundPlaywright.has(entry))
      violations.push(`stale backendPlaywrightIntegrationFiles entry in hygiene.ts: ${entry}`);
  for (const file of specs) {
    const source = await readFile(resolve(root, file), "utf8");
    const lines = source.split("\n").length;
    if (lines > ast.MAX_BROWSER_SPEC_LINES)
      violations.push(`browser spec LOC exceeds ${ast.MAX_BROWSER_SPEC_LINES} (${lines}): ${file}`);
    if (/\bwaitForTimeout\s*\(/.test(ast.stripComments(source)))
      violations.push(
        `page.waitForTimeout sleep forbidden in browser spec (use deterministic Playwright locators): ${file}`,
      );
  }

  const biome = JSON.parse(await readFile(resolve(root, "biome.json"), "utf8")) as {
    overrides?: Array<{
      includes?: string[];
      linter?: { rules?: { complexity?: { noExcessiveCognitiveComplexity?: unknown } } };
    }>;
  };
  for (const entry of biome.overrides ?? [])
    if (entry.linter?.rules?.complexity?.noExcessiveCognitiveComplexity === "off")
      violations.push(
        `Biome cognitive-complexity exemptions are forbidden in biome.json (${(entry.includes ?? []).length} entries)`,
      );
  const pkg = JSON.parse(await readFile(resolve(root, "package.json"), "utf8")) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  for (const dep of [
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.devDependencies ?? {}),
  ])
    if (/^@mastra\//.test(dep))
      violations.push(`@mastra/* dependency forbidden (use @ai-sdk/* directly): ${dep}`);

  const appRootFound = new Set<string>();
  for (const file of await loadGlob("*.{ts,tsx}", resolve(root, "apps/kabiro/src"))) {
    if (isTestOrGen(file)) continue;
    appRootFound.add(file);
    if (!allowedAppRootFiles.has(file))
      violations.push(
        `new loose root module in apps/kabiro/src/ forbidden (place in an owned feature directory): apps/kabiro/src/${file}`,
      );
  }
  for (const allowed of allowedAppRootFiles)
    if (!appRootFound.has(allowed))
      violations.push(`stale allowedAppRootFiles entry in hygiene.ts: ${allowed}`);

  let [nativeLines, pgTriggers] = [0, 0];
  for (const file of await loadGlob("packages/db/native/*.sql")) {
    const source = await readFile(resolve(root, file), "utf8");
    nativeLines += source.trimEnd().split("\n").length;
    pgTriggers +=
      source
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/--[^\n]*/g, "")
        .match(/\bCREATE\s+(?:OR\s+REPLACE\s+)?TRIGGER\b/gi)?.length ?? 0;
  }
  if (nativeLines > MAX_NATIVE_SQL_LINES)
    violations.push(
      `packages/db/native/*.sql total LOC exceeds ratchet ${MAX_NATIVE_SQL_LINES} (${nativeLines})`,
    );
  if (pgTriggers > MAX_PG_TRIGGERS)
    violations.push(
      `packages/db/native/*.sql PostgreSQL trigger count exceeds ratchet ${MAX_PG_TRIGGERS} (${pgTriggers}) — keep trigger governance in application code`,
    );

  for (const file of await loadGlob("packages/db/src/schema/*.ts")) {
    const source = await readFile(resolve(root, file), "utf8");
    for (const col of [...REMOVED_SCHEMA_JSONB_COLUMNS, "revisions"])
      if (new RegExp(`jsonb\\(\\s*["']${col}["']\\s*\\)`).test(source))
        violations.push(`${file}: JSONB column "${col}" violates the AGENTS.md Table-Drop Rule`);
    if (/["']uncertain["']/.test(source))
      violations.push(
        `${file}: status state "uncertain" is banned — use explicit "failed" / "blocked" states`,
      );
    if (file === "packages/db/src/schema/runtime.ts")
      for (const state of REMOVED_RUNTIME_ATTEMPT_STATES)
        if (new RegExp(`["']${state}["']`).test(source))
          violations.push(
            `${file}: intermediate RuntimeAttemptState "${state}" is banned — keep the 5-state model (starting|ready|paused|stopped|failed)`,
          );
  }
  for (const file of await loadGlob("packages/domain/src/*.ts"))
    if (
      !file.endsWith(".test.ts") &&
      /["']uncertain["']/.test(await readFile(resolve(root, file), "utf8"))
    )
      violations.push(
        `${file}: status state "uncertain" is banned in domain contracts — use explicit "failed" / "blocked" states`,
      );
}

async function checkHygiene() {
  const violations: string[] = [];
  const prodPaths = (
    await Promise.all([
      loadGlob("apps/kabiro/src/**/*.{ts,tsx}"),
      loadGlob("packages/*/src/**/*.{ts,tsx}"),
    ])
  )
    .flat()
    .filter((f) => !isTestOrGen(f));
  const prodFiles: FileEntry[] = await Promise.all(
    prodPaths.map(async (file) => {
      const source = await readFile(resolve(root, file), "utf8");
      return { file, source, clean: ast.stripComments(source) };
    }),
  );
  const appFiles = prodFiles.filter((e) => e.file.startsWith("apps/kabiro/src/"));

  checkStaleLanesEntries(violations);
  checkProductTSAndRatchets(prodFiles, violations);
  await Promise.all([
    checkUnitTestContracts(violations),
    checkI18nLocales(appFiles, violations),
    checkCSSHygiene(appFiles, violations),
    checkStarterAndGoAndDocker(violations),
    checkTestAndConfigAndDbBoundaries(violations),
  ]);
  return violations;
}

if (import.meta.main) {
  const violations = await checkHygiene();
  if (violations.length > 0) {
    for (const v of violations) console.error(`hygiene: ${v}`);
    console.error(`Kabiro hygiene: ${violations.length} violation(s)`);
    process.exit(1);
  }
  console.log("Kabiro hygiene: 0 violations");
}
