import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type ts from "typescript";
import {
  findAdvisoryLock32BitViolations,
  findBlobStoreInTransactionViolations,
  findBrowserGatewayRootExecViolations,
  findClientPollingLoopViolations,
  findDuplicateBoundedCommandViolations,
  findFreshWriteAuthViolations,
  findGoPrivilegeHardeningViolations,
  findLifecycleTimerSprawlViolations,
  findMissingStaleCacheKeyViolations,
  findObjectKeyedShowViolations,
  findOneShotSolidEffectViolations,
  findRawServerCallReadInEffectViolations,
  findRawServerEndpointFetchViolations,
  findServerFunctionValidatorViolations,
  findSolidErroredAccessorViolations,
  findSolidLegacyApiViolations,
  findSolidPropsDestructuringViolations,
  findSuppressionViolations,
  findTestContractViolations,
  findUnboundedFormDataViolations,
  findUnmemoizedSolidEffectViolations,
  findUnpinnedDockerfileFromViolations,
  findUnsafeTokenCompareViolations,
  findUnusedProcStartViolations,
  hasControlledInputOnInput,
  hasRawSelectElement,
  hasRawTextareaElement,
  hasRawTextInputElement,
  MAX_BROWSER_SPEC_LINES,
  MAX_GO_FILE_LINES,
  MAX_TS_FILE_LINES,
  parseTypeScriptSource,
  stripComments,
} from "./hygiene-ast";
import { heavyUnitFiles, laneExceptionSets } from "./lanes";

export {
  findAdvisoryLock32BitViolations,
  findBlobStoreInTransactionViolations,
  findBrowserGatewayRootExecViolations,
  findClientPollingLoopViolations,
  findDuplicateBoundedCommandViolations,
  findFreshWriteAuthViolations,
  findGoPrivilegeHardeningViolations,
  findLifecycleTimerSprawlViolations,
  findMissingStaleCacheKeyViolations,
  findObjectKeyedShowViolations,
  findOneShotSolidEffectViolations,
  findRawServerCallReadInEffectViolations,
  findRawServerEndpointFetchViolations,
  findServerFunctionValidatorViolations,
  findSolidErroredAccessorViolations,
  findSolidLegacyApiViolations,
  findSolidPropsDestructuringViolations,
  findSuppressionViolations,
  findTestContractViolations,
  findUnboundedFormDataViolations,
  findUnmemoizedSolidEffectViolations,
  findUnpinnedDockerfileFromViolations,
  findUnsafeTokenCompareViolations,
  findUnusedProcStartViolations,
  hasControlledInputOnInput,
  hasRawSelectElement,
  hasRawTextareaElement,
  hasRawTextInputElement,
};

const root = resolve(import.meta.dir, "../..");

// Integration suites that exercise Playwright against an owned K8s/Substrate/Forge backend
// fixture (not pure browser UI journeys).
const backendPlaywrightIntegrationFiles = new Set([
  "test/integration/developer-ide-runtime.test.ts",
  "test/integration/forge-access.test.ts",
  "test/integration/starter-preview-auth.test.ts",
]);

// Local browser UI clock/timer ticks only (zero network polling).
const allowedBrowserIntervalFiles = new Set([
  "apps/kabiro/src/platform/access/fresh-authentication.tsx",
  "apps/kabiro/src/planning/knowledge/workspace-generation.tsx",
  "apps/kabiro/src/app/ui/wait-elapsed.ts",
  "apps/kabiro/src/integrations/voice/voice-recorder.ts",
]);

// Go files inside services/runtime-connector/internal/browser/ that run inside the UID 0
// gateway process and therefore must drop privileges on every exec.Command.
const browserGatewayRootExecFiles = new Set([
  "services/runtime-connector/internal/browser/browser_recording.go",
  "services/runtime-connector/internal/browser/native_browser_gateway.go",
  "services/runtime-connector/internal/browser/native_browser_worker.go",
]);

async function checkStaleLanesEntries(violations: string[]) {
  for (const { name, suffix, entries } of laneExceptionSets) {
    for (const item of entries) {
      if (!existsSync(resolve(root, "test/integration", `${item}${suffix}`))) {
        violations.push(`stale scripts/testing/lanes.ts entry in ${name}: ${item}`);
      }
    }
  }
  for (const file of heavyUnitFiles) {
    if (!existsSync(resolve(root, file))) {
      violations.push(`stale scripts/testing/lanes.ts entry in heavyUnitFiles: ${file}`);
    }
  }
}

async function checkUnitTestContracts(violations: string[]) {
  let scanned = 0;
  for (const pattern of [
    "apps/**/*.test.{ts,tsx}",
    "packages/**/*.test.{ts,tsx}",
    "scripts/**/*.test.ts",
    "test/support/**/*.test.ts",
  ]) {
    for await (const file of new Bun.Glob(pattern).scan({ cwd: root })) {
      scanned += 1;
      const content = await readFile(resolve(root, file), "utf8");
      violations.push(...findTestContractViolations(file, content));
    }
  }
  if (scanned === 0) violations.push("unit test contract check scanned 0 test files");
}

async function checkI18nLocales(violations: string[]) {
  const localeDir = resolve(root, "apps/kabiro/src/app/i18n/locales");
  const enFiles = [...new Bun.Glob("en/*.ts").scanSync({ cwd: localeDir })]
    .filter((file) => file !== "en/index.ts")
    .sort();
  const deFiles = new Set(
    [...new Bun.Glob("de/*.ts").scanSync({ cwd: localeDir })].filter(
      (file) => file !== "de/index.ts",
    ),
  );
  if (enFiles.length === 0) {
    violations.push("i18n check found 0 English locale files");
    return;
  }
  const nonLocaleSources: string[] = [];
  for await (const file of new Bun.Glob("apps/kabiro/src/**/*.{ts,tsx}").scan({ cwd: root })) {
    if (file.includes("i18n/locales/") || /\.(?:test|spec)\.[cm]?tsx?$/.test(file)) continue;
    nonLocaleSources.push(stripComments(await readFile(resolve(root, file), "utf8")));
  }
  const corpus = nonLocaleSources.join("\n");
  for (const deRel of deFiles) {
    if (!enFiles.includes(deRel.replace(/^de\//, "en/"))) {
      violations.push(`orphan German locale file without English counterpart: ${deRel}`);
    }
  }
  for (const rel of enFiles) {
    const ns = rel.slice("en/".length, -".ts".length);
    const deRel = rel.replace(/^en\//, "de/");
    const dePath = resolve(localeDir, deRel);
    if (!existsSync(dePath)) {
      violations.push(`missing German locale file for ${rel}`);
      continue;
    }
    const enKeys = new Set(
      [
        ...(await readFile(resolve(localeDir, rel), "utf8")).matchAll(
          /^\s{2}([a-zA-Z0-9_]+)\s*:/gm,
        ),
      ].map((m) => m[1] ?? ""),
    );
    const deKeys = new Set(
      [...(await readFile(dePath, "utf8")).matchAll(/^\s{2}([a-zA-Z0-9_]+)\s*:/gm)].map(
        (m) => m[1] ?? "",
      ),
    );
    for (const key of enKeys) {
      if (!deKeys.has(key)) violations.push(`i18n key missing in ${deRel}: ${key}`);
      const qualified = `${ns}.${key}`;
      if (
        key &&
        !corpus.includes(`"${qualified}"`) &&
        !corpus.includes(`'${qualified}'`) &&
        !corpus.includes(`\`${qualified}\``)
      ) {
        violations.push(`unused i18n key in ${rel}: ${qualified}`);
      }
    }
    for (const key of deKeys) {
      if (!enKeys.has(key)) violations.push(`extra i18n key in ${deRel} not in ${rel}: ${key}`);
    }
  }
}

async function checkCSSTokenLiveness(violations: string[]) {
  const tokensCSS = stripComments(
    await readFile(resolve(root, "apps/kabiro/src/app/styles/tokens.css"), "utf8"),
  );
  const declared = new Set<string>();
  const tokenDeps = new Map<string, Set<string>>();
  for (const match of tokensCSS.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)) {
    const name = match[1];
    if (!name) continue;
    declared.add(name);
    const deps = tokenDeps.get(name) ?? new Set<string>();
    tokenDeps.set(name, deps);
    for (const ref of (match[2] ?? "").matchAll(/var\(\s*(--[a-z0-9-]+)/g)) {
      if (ref[1]) deps.add(ref[1]);
    }
  }
  const usedExternal = new Set<string>();
  for await (const file of new Bun.Glob("apps/kabiro/src/**/*.{css,ts,tsx}").scan({ cwd: root })) {
    if (
      file === "apps/kabiro/src/app/styles/tokens.css" ||
      /\.(?:test|spec)\.[cm]?tsx?$/.test(file)
    )
      continue;
    const content = stripComments(await readFile(resolve(root, file), "utf8"));
    for (const match of content.matchAll(/--[a-z0-9-]+/g)) {
      if (match[0]) usedExternal.add(match[0]);
    }
  }
  const reachable = new Set<string>(usedExternal);
  const queue = [...usedExternal];
  for (let i = 0; i < queue.length; i++) {
    for (const dep of tokenDeps.get(queue[i] ?? "") ?? []) {
      if (!reachable.has(dep)) {
        reachable.add(dep);
        queue.push(dep);
      }
    }
  }
  for (const token of declared) {
    if (!reachable.has(token))
      violations.push(`unused CSS custom property in tokens.css: ${token}`);
  }
}

async function checkControlsCSSSingleImport(violations: string[]) {
  const styleContent = stripComments(
    await readFile(resolve(root, "apps/kabiro/src/app/styles/style.css"), "utf8"),
  );
  if (!/@import\s+["']\.\.\/ui\/controls\.css["']/.test(styleContent)) {
    violations.push("apps/kabiro/src/app/styles/style.css must import ../ui/controls.css");
  }
  for await (const file of new Bun.Glob("apps/kabiro/src/**/*.{css,ts,tsx}").scan({ cwd: root })) {
    if (file === "apps/kabiro/src/app/styles/style.css" || /\.(?:test|spec)\.[cm]?tsx?$/.test(file))
      continue;
    const clean = stripComments(await readFile(resolve(root, file), "utf8"));
    if (/(?:@import|from|import)\s+["'][^"']*ui\/controls\.css["']/.test(clean)) {
      violations.push(
        `ui/controls.css must only be imported once by apps/kabiro/src/app/styles/style.css (found in ${file})`,
      );
    }
  }
}

function runSolidStartAstRules(
  file: string,
  source: string,
  syntax: () => ts.SourceFile,
  violations: string[],
) {
  violations.push(...findSolidErroredAccessorViolations(file, source, syntax));
  violations.push(...findOneShotSolidEffectViolations(file, source, syntax));
  violations.push(...findUnmemoizedSolidEffectViolations(file, source, syntax));
  violations.push(...findSolidLegacyApiViolations(file, source, syntax));
  violations.push(...findSolidPropsDestructuringViolations(file, source, syntax));
  violations.push(...findObjectKeyedShowViolations(file, source, syntax));
  violations.push(...findRawServerCallReadInEffectViolations(file, source, syntax));
  violations.push(...findRawServerEndpointFetchViolations(file, source, syntax));
  if (
    file.startsWith("apps/kabiro/src/platform/server-functions/") ||
    file.startsWith("templates/starter-app/src/server-functions/")
  ) {
    violations.push(...findServerFunctionValidatorViolations(file, source, syntax));
  }
}

async function checkStarterSolidStartHygiene(violations: string[]) {
  let scanned = 0;
  for await (const file of new Bun.Glob("templates/starter-app/src/**/*.{ts,tsx}").scan({
    cwd: root,
  })) {
    if (
      /\.(?:test|spec)\.[cm]?tsx?$/.test(file) ||
      file.endsWith(".generated.ts") ||
      file.endsWith("routeTree.gen.ts")
    ) {
      continue;
    }
    scanned += 1;
    const source = await readFile(resolve(root, file), "utf8");
    let parsed: ts.SourceFile | undefined;
    const syntax = () => (parsed ??= parseTypeScriptSource(file, source));
    runSolidStartAstRules(file, source, syntax, violations);
  }
  if (scanned === 0) {
    violations.push("starter Solid 2.0 + TanStack Start hygiene check scanned 0 files");
  }
}

async function checkTSProductHygiene(violations: string[]) {
  const browserIntervals = new Set<string>();
  const declaredTransitions: Array<{ file: string; name: string }> = [];
  const cleanSources: string[] = [];

  for (const pattern of ["apps/kabiro/src/**/*.{ts,tsx}", "packages/*/src/**/*.{ts,tsx}"]) {
    for await (const file of new Bun.Glob(pattern).scan({ cwd: root })) {
      if (
        /\.(?:test|spec)\.[cm]?tsx?$/.test(file) ||
        file.endsWith(".generated.ts") ||
        file.endsWith("routeTree.gen.ts")
      )
        continue;
      const source = await readFile(resolve(root, file), "utf8");
      const clean = stripComments(source);
      cleanSources.push(clean);
      let parsed: ts.SourceFile | undefined;
      const syntax = () => (parsed ??= parseTypeScriptSource(file, source));

      for (const match of clean.matchAll(/\b(?:export\s+)?const\s+([A-Z0-9_]+_TRANSITIONS)\b/g)) {
        if (match[1]) declaredTransitions.push({ file, name: match[1] });
      }
      violations.push(...findSuppressionViolations(file, source));
      violations.push(...findAdvisoryLock32BitViolations(file, source));

      if (!file.includes("i18n/locales/")) {
        const lineCount = source.split("\n").length;
        if (lineCount > MAX_TS_FILE_LINES) {
          violations.push(`TS/TSX file LOC exceeds ${MAX_TS_FILE_LINES} (${lineCount}): ${file}`);
        }
      }

      if (file.startsWith("apps/kabiro/src/")) {
        violations.push(...findBlobStoreInTransactionViolations(file, source, syntax));
        runSolidStartAstRules(file, source, syntax, violations);
        violations.push(...findMissingStaleCacheKeyViolations(file, source, syntax));
        violations.push(...findUnboundedFormDataViolations(file, source));
        violations.push(...findUnsafeTokenCompareViolations(file, source));
        violations.push(...findLifecycleTimerSprawlViolations(file, source));
        if (file.startsWith("apps/kabiro/src/platform/server-functions/")) {
          violations.push(...findFreshWriteAuthViolations(file, source, syntax));
        }
        violations.push(...findDuplicateBoundedCommandViolations(file, source));
        if (
          !file.startsWith("apps/kabiro/src/app/realtime/") &&
          /\bfunction\s+createReadChannel\s*\(/.test(clean)
        ) {
          violations.push(
            `duplicate createReadChannel helper forbidden (use createLiveQuery from app/realtime/reads): ${file}`,
          );
        }
        if (/-api\.ts$/.test(file)) {
          violations.push(
            `*-api.ts sub-barrel forbidden (use a single api.ts per feature): ${file}`,
          );
        }
        if (
          /^apps\/kabiro\/src\/[^/]+\/[^/]+\/controller[^/]*\.ts$/.test(file) &&
          /\bcreateForgejoClient\s*\(/.test(clean)
        ) {
          violations.push(
            `controller must receive shared Forgejo client from server wiring instead of calling createForgejoClient(): ${file}`,
          );
        }
        if (file.endsWith(".tsx") && !file.startsWith("apps/kabiro/src/app/ui/")) {
          if (hasRawTextInputElement(source)) {
            violations.push(
              `raw <input> text/search control forbidden (use Input from apps/kabiro/src/app/ui/input): ${file}`,
            );
          }
          if (hasRawSelectElement(source)) {
            violations.push(
              `raw <select> forbidden (use Kabiro's Select/ChoiceSelect wrapper): ${file}`,
            );
          }
          if (hasRawTextareaElement(source)) {
            violations.push(
              `raw <textarea> forbidden (use Textarea from apps/kabiro/src/app/ui/input): ${file}`,
            );
          }
          if (hasControlledInputOnInput(source)) {
            violations.push(
              `wrapped <Input>/<Textarea> must use onValueChange instead of onInput (prevents @ui-sdk/solid keepControlled reset): ${file}`,
            );
          }
        }
        const isServerWorkerState = file.endsWith("/worker-state.ts");
        const isBrowserFile =
          !isServerWorkerState &&
          (file.endsWith(".tsx") ||
            file.startsWith("apps/kabiro/src/app/ui/") ||
            file.startsWith("apps/kabiro/src/app/desktop/") ||
            file.startsWith("apps/kabiro/src/app/navigation/") ||
            file.startsWith("apps/kabiro/src/app/realtime/") ||
            file.startsWith("apps/kabiro/src/shared/") ||
            file.endsWith("-state.ts") ||
            file.endsWith("-client.ts") ||
            file.endsWith("/client.ts") ||
            file.endsWith("/voice-recorder.ts"));
        if (isBrowserFile) {
          violations.push(...findClientPollingLoopViolations(file, source, syntax));
          if (/\bsetInterval\s*\(/.test(clean)) {
            browserIntervals.add(file);
          }
        }
      }
    }
  }

  for (const { file, name } of declaredTransitions) {
    const refRe = new RegExp(`\\b${name}\\b`, "g");
    let refs = 0;
    for (const clean of cleanSources) {
      refs += clean.match(refRe)?.length ?? 0;
    }
    if (refs <= 1) violations.push(`write-only transitions table in ${file}: ${name}`);
  }

  for (const file of browserIntervals) {
    if (!allowedBrowserIntervalFiles.has(file)) {
      violations.push(`browser setInterval polling forbidden (use SSE or DOM observers): ${file}`);
    }
  }
  for (const allowed of allowedBrowserIntervalFiles) {
    if (!existsSync(resolve(root, allowed))) {
      violations.push(`stale allowedBrowserIntervalFiles entry in hygiene.ts: ${allowed}`);
    }
  }
}

async function checkGoHygiene(violations: string[]) {
  for await (const file of new Bun.Glob("services/**/*.go").scan({ cwd: root })) {
    if (file.endsWith("_test.go")) continue;
    const source = await readFile(resolve(root, file), "utf8");
    const lineCount = source.split("\n").length;
    if (lineCount > MAX_GO_FILE_LINES) {
      violations.push(`Go file LOC exceeds ${MAX_GO_FILE_LINES} (${lineCount}): ${file}`);
    }
    if (browserGatewayRootExecFiles.has(file)) {
      violations.push(...findBrowserGatewayRootExecViolations(file, source));
    }
    violations.push(...findGoPrivilegeHardeningViolations(file, source));
  }
}

async function checkTestAndSpecBoundaries(violations: string[]) {
  for await (const file of new Bun.Glob("test/fixtures/**/*.{test,spec}.ts").scan({ cwd: root })) {
    violations.push(`unit tests for test fixtures/harnesses are forbidden: ${file}`);
  }
  const foundPlaywright = new Set<string>();
  for await (const file of new Bun.Glob("test/integration/**/*.test.ts").scan({ cwd: root })) {
    const source = await readFile(resolve(root, file), "utf8");
    violations.push(...findUnusedProcStartViolations(file, source));
    const clean = stripComments(source);
    if (/from\s+["'](?:@playwright\/test|playwright)["']/.test(clean)) {
      foundPlaywright.add(file);
      if (!backendPlaywrightIntegrationFiles.has(file)) {
        violations.push(
          `browser tests belong in test/browser/*.spec.ts, not test/integration/: ${file}`,
        );
      }
    }
    if (/\.setContent\s*\(|data:text\/html/.test(clean)) {
      violations.push(`synthetic HTML harness forbidden in test/integration/: ${file}`);
    }
  }
  for (const entry of backendPlaywrightIntegrationFiles) {
    if (!foundPlaywright.has(entry)) {
      violations.push(`stale backendPlaywrightIntegrationFiles entry in hygiene.ts: ${entry}`);
    }
  }

  for await (const file of new Bun.Glob("test/browser/**/*.spec.ts").scan({ cwd: root })) {
    const source = await readFile(resolve(root, file), "utf8");
    const lineCount = source.split("\n").length;
    if (lineCount > MAX_BROWSER_SPEC_LINES) {
      violations.push(`browser spec LOC exceeds ${MAX_BROWSER_SPEC_LINES} (${lineCount}): ${file}`);
    }
    if (/\bwaitForTimeout\s*\(/.test(stripComments(source))) {
      violations.push(
        `page.waitForTimeout sleep forbidden in browser spec (use deterministic Playwright locators): ${file}`,
      );
    }
  }
}

async function checkBiomeComplexityRatchet(violations: string[]) {
  const biome = JSON.parse(await readFile(resolve(root, "biome.json"), "utf8")) as {
    overrides?: Array<{
      includes?: string[];
      linter?: { rules?: { complexity?: { noExcessiveCognitiveComplexity?: unknown } } };
    }>;
  };
  for (const entry of biome.overrides ?? []) {
    if (entry.linter?.rules?.complexity?.noExcessiveCognitiveComplexity === "off") {
      violations.push(
        `Biome cognitive-complexity exemptions are forbidden in biome.json (${(entry.includes ?? []).length} entries)`,
      );
    }
  }
}

async function checkAgentsStudioBoundaries(violations: string[]) {
  const pkg = JSON.parse(await readFile(resolve(root, "package.json"), "utf8")) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  for (const dep of [
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.devDependencies ?? {}),
  ]) {
    if (/^@mastra\/(?:ee|studio|enterprise)(?:$|\/)/.test(dep)) {
      violations.push(`Mastra EE/Studio dependency forbidden (AGENTS.md): ${dep}`);
    }
  }
}

// Required framework and process entrypoints under apps/kabiro/src/.
// All other modules belong in an owned feature/layer subdirectory.
const allowedAppRootFiles = new Set([
  "client.tsx",
  "router.tsx",
  "server.ts",
  "start-server.ts",
  "start.ts",
]);

async function checkAppRootBoundary(violations: string[]) {
  const found = new Set<string>();
  for await (const file of new Bun.Glob("*.{ts,tsx}").scan({
    cwd: resolve(root, "apps/kabiro/src"),
  })) {
    if (/\.(?:test|spec)\.[cm]?tsx?$/.test(file) || file === "routeTree.gen.ts") continue;
    found.add(file);
    if (!allowedAppRootFiles.has(file)) {
      violations.push(
        `new loose root module in apps/kabiro/src/ forbidden (place in an owned feature directory): apps/kabiro/src/${file}`,
      );
    }
  }
  for (const allowed of allowedAppRootFiles) {
    if (!found.has(allowed)) {
      violations.push(`stale allowedAppRootFiles entry in hygiene.ts: ${allowed}`);
    }
  }
}

const MAX_NATIVE_SQL_LINES = 23;
const MAX_PG_TRIGGERS = 1;
const MAX_TINY_PROD_FILES = 32;
const MAX_FEATURE_DIR_FILES = 38;
const MAX_TEST_FIXTURE_FILES = 24;
const MAX_INTEGRATION_TEST_FILES = 76;
const MAX_UNIT_TEST_FILES = 81;
const MAX_CREATE_EFFECT = 30;
const MAX_CREATE_CHANGE_EFFECT = 79;
const MAX_FOR_UPDATE_LOCKS = 68;

const REMOVED_SCHEMA_JSONB_COLUMNS = [
  "staging_promotions",
  "delivery_approvals",
  "responsibility_events",
  "provision_resources",
  "spending_cap",
  "replay_cursors",
  "active_event_ids",
];
const REMOVED_RUNTIME_ATTEMPT_STATES = [
  "provisioning",
  "create-intended",
  "pausing",
  "resuming",
  "stopping",
];

async function checkFileTreeHygiene(violations: string[]) {
  let tinyProdFiles = 0;
  const featureDirCounts = new Map<string, number>();

  for (const base of ["apps/kabiro/src", "packages"]) {
    for await (const rel of new Bun.Glob("**/*.{ts,tsx}").scan({ cwd: resolve(root, base) })) {
      const file = `${base}/${rel}`;
      if (
        /\.(?:test|spec)\.[cm]?tsx?$/.test(file) ||
        file === "apps/kabiro/src/routeTree.gen.ts" ||
        (base === "packages" && !/^packages\/[^/]+\/src\//.test(file))
      ) {
        continue;
      }
      const featureMatch = /^apps\/kabiro\/src\/([^/]+\/[^/]+)\//.exec(file);
      if (featureMatch?.[1]) {
        featureDirCounts.set(featureMatch[1], (featureDirCounts.get(featureMatch[1]) ?? 0) + 1);
      }
      const isExemptTiny =
        file.endsWith(".d.ts") ||
        file.endsWith("/api.ts") ||
        file.endsWith("/client.ts") ||
        file.startsWith("apps/kabiro/src/routes/") ||
        file === "packages/db/src/schema/namespaces.ts";
      if (!isExemptTiny) {
        const source = await readFile(resolve(root, file), "utf8");
        const lineCount = source.trimEnd().split("\n").length;
        if (lineCount < 25) tinyProdFiles += 1;
      }
    }
  }

  let fixtureFiles = 0;
  for await (const _ of new Bun.Glob("test/fixtures/*.ts").scan({ cwd: root })) {
    fixtureFiles += 1;
  }

  let integrationTestFiles = 0;
  for await (const _ of new Bun.Glob("test/integration/**/*.test.ts").scan({ cwd: root })) {
    integrationTestFiles += 1;
  }

  let unitTestFiles = 0;
  for (const pattern of ["apps/**/*.test.{ts,tsx}", "packages/**/*.test.{ts,tsx}"]) {
    for await (const _ of new Bun.Glob(pattern).scan({ cwd: root })) {
      unitTestFiles += 1;
    }
  }

  if (tinyProdFiles > MAX_TINY_PROD_FILES) {
    violations.push(
      `tiny prod TS/TSX files (<25 LOC) exceed anti-shredding ratchet ${MAX_TINY_PROD_FILES} (${tinyProdFiles}) — inline tiny pass-through helpers into their owning module`,
    );
  }
  for (const [feature, count] of [...featureDirCounts.entries()].sort()) {
    if (count > MAX_FEATURE_DIR_FILES) {
      violations.push(
        `feature directory apps/kabiro/src/${feature} exceeds ${MAX_FEATURE_DIR_FILES} prod files (${count})`,
      );
    }
  }
  if (fixtureFiles > MAX_TEST_FIXTURE_FILES) {
    violations.push(
      `test/fixtures/*.ts count exceeds ratchet ${MAX_TEST_FIXTURE_FILES} (${fixtureFiles}) — reuse or extend existing fixture modules`,
    );
  }
  if (integrationTestFiles > MAX_INTEGRATION_TEST_FILES) {
    violations.push(
      `test/integration/**/*.test.ts count exceeds ratchet ${MAX_INTEGRATION_TEST_FILES} (${integrationTestFiles}) — extend existing domain suites with test.each tables instead of per-PR test files`,
    );
  }
  if (unitTestFiles > MAX_UNIT_TEST_FILES) {
    violations.push(
      `unit test file count (apps/**/*.test.{ts,tsx}, packages/**/*.test.{ts,tsx}) exceeds ratchet ${MAX_UNIT_TEST_FILES} (${unitTestFiles}) — extend existing suites with test.each tables`,
    );
  }
}

async function checkDockerfilePinning(violations: string[]) {
  let scanned = 0;
  for await (const file of new Bun.Glob("deploy/**/Dockerfile").scan({ cwd: root })) {
    scanned += 1;
    const source = await readFile(resolve(root, file), "utf8");
    violations.push(...findUnpinnedDockerfileFromViolations(file, source));
  }
  if (scanned === 0) violations.push("Dockerfile pinning check scanned 0 Dockerfiles");
}

async function checkDatabaseHygiene(violations: string[]) {
  let nativeLines = 0;
  let pgTriggers = 0;
  for await (const file of new Bun.Glob("packages/db/native/*.sql").scan({ cwd: root })) {
    const source = await readFile(resolve(root, file), "utf8");
    nativeLines += source.trimEnd().split("\n").length;
    const cleanSql = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/--[^\n]*/g, "");
    pgTriggers += cleanSql.match(/\bCREATE\s+(?:OR\s+REPLACE\s+)?TRIGGER\b/gi)?.length ?? 0;
  }
  if (nativeLines > MAX_NATIVE_SQL_LINES) {
    violations.push(
      `packages/db/native/*.sql total LOC exceeds ratchet ${MAX_NATIVE_SQL_LINES} (${nativeLines})`,
    );
  }
  if (pgTriggers > MAX_PG_TRIGGERS) {
    violations.push(
      `packages/db/native/*.sql PostgreSQL trigger count exceeds ratchet ${MAX_PG_TRIGGERS} (${pgTriggers}) — keep trigger governance in application code`,
    );
  }
  for await (const file of new Bun.Glob("packages/db/src/schema/*.ts").scan({ cwd: root })) {
    const source = await readFile(resolve(root, file), "utf8");
    for (const col of REMOVED_SCHEMA_JSONB_COLUMNS) {
      if (new RegExp(`jsonb\\(\\s*["']${col}["']\\s*\\)`).test(source)) {
        violations.push(
          `${file}: dropped JSONB history/mirror column "${col}" violates the AGENTS.md Table-Drop Rule`,
        );
      }
    }
    if (/jsonb\(\s*["']revisions["']\s*\)/.test(source)) {
      violations.push(
        `${file}: JSONB history array column "revisions" violates the AGENTS.md Table-Drop Rule`,
      );
    }
    if (/["']uncertain["']/.test(source)) {
      violations.push(
        `${file}: status state "uncertain" is banned — use explicit "failed" / "blocked" states`,
      );
    }
    if (file === "packages/db/src/schema/runtime.ts") {
      for (const state of REMOVED_RUNTIME_ATTEMPT_STATES) {
        if (new RegExp(`["']${state}["']`).test(source)) {
          violations.push(
            `${file}: intermediate RuntimeAttemptState "${state}" is banned — keep the 5-state model (starting|ready|paused|stopped|failed)`,
          );
        }
      }
    }
  }
  for await (const file of new Bun.Glob("packages/domain/src/*.ts").scan({ cwd: root })) {
    if (file.endsWith(".test.ts")) continue;
    const source = await readFile(resolve(root, file), "utf8");
    if (/["']uncertain["']/.test(source)) {
      violations.push(
        `${file}: status state "uncertain" is banned in domain contracts — use explicit "failed" / "blocked" states`,
      );
    }
  }
}

async function checkAntiRegressionRatchets(violations: string[]) {
  let createEffects = 0;
  let createChangeEffects = 0;
  let forUpdates = 0;
  for await (const rel of new Bun.Glob("**/*.{ts,tsx}").scan({
    cwd: resolve(root, "apps/kabiro/src"),
  })) {
    const file = `apps/kabiro/src/${rel}`;
    if (/\.(?:test|spec)\.[cm]?tsx?$/.test(file) || file === "apps/kabiro/src/routeTree.gen.ts") {
      continue;
    }
    const source = await readFile(resolve(root, file), "utf8");
    createEffects += source.match(/\bcreateEffect\s*\(/g)?.length ?? 0;
    createChangeEffects += source.match(/\bcreateChangeEffect\s*\(/g)?.length ?? 0;
    forUpdates +=
      source.match(/FOR\s+(?:NO\s+KEY\s+)?UPDATE|\.for\(\s*"(?:no key )?update"/g)?.length ?? 0;
    if (/\bfirst(?:Scope|Active|Busy)\b/.test(source)) {
      violations.push(
        `${file}: manual firstScope/firstActive/firstBusy effect guard is banned — use createSettingsDraftStore or derived signals`,
      );
    }
    if (/createMemo\([^)]*\\0/.test(source)) {
      violations.push(
        `${file}: null-byte \\0 string-concat createMemo hack is banned — use typed tuples or createStore`,
      );
    }
    if (
      file.startsWith("apps/kabiro/src/coding/runtime/") &&
      !file.startsWith("apps/kabiro/src/coding/runtime/hub")
    ) {
      for (const state of REMOVED_RUNTIME_ATTEMPT_STATES) {
        if (new RegExp(`["']${state}["']`).test(source)) {
          violations.push(
            `${file}: removed RuntimeAttemptState "${state}" is banned in coding/runtime`,
          );
        }
      }
    }
  }
  if (createEffects > MAX_CREATE_EFFECT) {
    violations.push(
      `apps/kabiro/src createEffect() count exceeds ratchet ${MAX_CREATE_EFFECT} (${createEffects}) — prefer createMemo, derived signals, createStore, or onSettled`,
    );
  }
  if (createChangeEffects > MAX_CREATE_CHANGE_EFFECT) {
    violations.push(
      `apps/kabiro/src createChangeEffect() count exceeds ratchet ${MAX_CREATE_CHANGE_EFFECT} (${createChangeEffects}) — prefer derived signals, createStore, or event handlers`,
    );
  }
  if (forUpdates > MAX_FOR_UPDATE_LOCKS) {
    violations.push(
      `apps/kabiro/src FOR UPDATE lock count exceeds ratchet ${MAX_FOR_UPDATE_LOCKS} (${forUpdates}) — authorize once at command boundaries and rely on atomic CAS/unique constraints`,
    );
  }
}

async function checkHygiene() {
  const violations: string[] = [];
  await Promise.all([
    checkStaleLanesEntries(violations),
    checkUnitTestContracts(violations),
    checkI18nLocales(violations),
    checkCSSTokenLiveness(violations),
    checkControlsCSSSingleImport(violations),
    checkTSProductHygiene(violations),
    checkStarterSolidStartHygiene(violations),
    checkGoHygiene(violations),
    checkTestAndSpecBoundaries(violations),
    checkBiomeComplexityRatchet(violations),
    checkAgentsStudioBoundaries(violations),
    checkAppRootBoundary(violations),
    checkDockerfilePinning(violations),
    checkDatabaseHygiene(violations),
    checkAntiRegressionRatchets(violations),
    checkFileTreeHygiene(violations),
  ]);
  return violations;
}

if (import.meta.main) {
  const violations = await checkHygiene();
  if (violations.length > 0) {
    for (const violation of violations) console.error(`hygiene: ${violation}`);
    console.error(`Kabiro hygiene: ${violations.length} violation(s)`);
    process.exit(1);
  }
  console.log("Kabiro hygiene: 0 violations");
}
