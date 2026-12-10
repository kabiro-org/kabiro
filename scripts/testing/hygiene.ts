import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  findAdvisoryLock32BitViolations,
  findBlobStoreInTransactionViolations,
  findBrowserGatewayRootExecViolations,
  findCssLayerDisplayOverrideViolations,
  findDeprecatedZodV3Violations,
  findDuplicateBoundedCommandViolations,
  findEmptyCatchViolations,
  findFreshWriteAuthViolations,
  findGoPrivilegeHardeningViolations,
  findLegacyTooltipViolations,
  findLifecycleTimerSprawlViolations,
  findMissingMetaJsonbCheckViolations,
  findMissingStaleCacheKeyViolations,
  findNonApiAuthorizeViolations,
  findObjectKeyedShowViolations,
  findOversizedClassAttributeViolations,
  findRawServerCallReadInEffectViolations,
  findSignalPropBagViolations,
  findSolidErroredAccessorViolations,
  findSuppressionViolations,
  findTestContractViolations,
  findUnboundedFormDataViolations,
  findUnmemoizedSolidEffectViolations,
  findUnpinnedDockerfileFromViolations,
  findUnpooledCoordinationViolations,
  findUnsafeShellRunnerViolations,
  findUnsafeTokenCompareViolations,
  hasControlledInputOnInput,
  hasRawSelectElement,
  hasRawTextareaElement,
  hasRawTextInputElement,
  MAX_BROWSER_SPEC_LINES,
  MAX_GO_FILE_LINES,
  MAX_TS_FILE_LINES,
  stripComments,
} from "./hygiene-ast";
import { heavyUnitFiles, laneExceptionSets } from "./lanes";

export {
  findAdvisoryLock32BitViolations,
  findBlobStoreInTransactionViolations,
  findBrowserGatewayRootExecViolations,
  findCssLayerDisplayOverrideViolations,
  findDeprecatedZodV3Violations,
  findDuplicateBoundedCommandViolations,
  findEmptyCatchViolations,
  findFreshWriteAuthViolations,
  findGoPrivilegeHardeningViolations,
  findLegacyTooltipViolations,
  findLifecycleTimerSprawlViolations,
  findMissingMetaJsonbCheckViolations,
  findMissingStaleCacheKeyViolations,
  findNonApiAuthorizeViolations,
  findObjectKeyedShowViolations,
  findOversizedClassAttributeViolations,
  findRawServerCallReadInEffectViolations,
  findSignalPropBagViolations,
  findSolidErroredAccessorViolations,
  findSuppressionViolations,
  findTestContractViolations,
  findUnboundedFormDataViolations,
  findUnmemoizedSolidEffectViolations,
  findUnpinnedDockerfileFromViolations,
  findUnpooledCoordinationViolations,
  findUnsafeShellRunnerViolations,
  findUnsafeTokenCompareViolations,
  hasControlledInputOnInput,
  hasRawSelectElement,
  hasRawTextareaElement,
  hasRawTextInputElement,
};

const root = resolve(import.meta.dir, "../..");

// Integration suites that exercise Playwright against an owned K8s/Substrate/Forge backend
// fixture (not pure browser UI journeys).
const backendPlaywrightIntegrationFiles = new Set([
  "test/integration/developer-ide-edge.test.ts",
  "test/integration/forge-access.test.ts",
  "test/integration/server-functions.test.ts",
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
  "services/runtime-connector/internal/browser/desktop_driver.go",
  "services/runtime-connector/internal/browser/desktop_recording.go",
]);

function packageRoot(specifier: string) {
  if (specifier.startsWith("@")) {
    const parts = specifier.split("/");
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier;
  }
  return specifier.split("/")[0] ?? specifier;
}

async function checkUnusedDependencies(violations: string[]) {
  const pkg = JSON.parse(await readFile(resolve(root, "package.json"), "utf8")) as {
    dependencies?: Record<string, string>;
  };
  const deps = Object.keys(pkg.dependencies ?? {});
  if (deps.length === 0) {
    violations.push("package.json has no runtime dependencies to check");
    return;
  }
  const imported = new Set<string>();
  let scanned = 0;
  const specifierRe =
    /(?:(?:import|export)\s+(?:[^"'`]*?\s+from\s+)?|import\s*\(|require\s*\(|@import\s+)["']([^"'./#][^"']*)["']/g;
  for (const pattern of [
    "apps/**/*.{ts,tsx,js,mjs,cjs,css}",
    "packages/**/*.{ts,tsx,js,mjs,cjs}",
    "scripts/**/*.{ts,tsx,js,mjs,cjs}",
    "deploy/**/*.{ts,tsx,js,mjs,cjs}",
  ]) {
    for await (const file of new Bun.Glob(pattern).scan({ cwd: root })) {
      if (
        file.includes("node_modules/") ||
        file.includes("/dist/") ||
        file.includes("/lib/") ||
        /\.(?:test|spec)\.[cm]?tsx?$/.test(file)
      )
        continue;
      scanned += 1;
      const clean = stripComments(await readFile(resolve(root, file), "utf8"));
      for (const match of clean.matchAll(specifierRe)) {
        if (match[1]) imported.add(packageRoot(match[1]));
      }
    }
  }
  if (scanned === 0) {
    violations.push("dependency check scanned 0 product files");
    return;
  }
  for (const dep of deps) {
    if (!imported.has(dep)) violations.push(`unused dependency in package.json: ${dep}`);
  }
}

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
    "apps/**/*.test.ts",
    "packages/**/*.test.ts",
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

async function checkUnusedServerFunctions(violations: string[]) {
  const sfFiles = [
    ...new Bun.Glob("apps/kabiro/src/platform/server-functions/*.ts").scanSync({ cwd: root }),
  ].filter(
    (file) =>
      !/(?:context|entry|endpoint|result|shared-reads)\.ts$/.test(file) &&
      !file.endsWith(".test.ts"),
  );
  const corpusChunks: string[] = [];
  for (const pattern of ["apps/kabiro/src/**/*.{ts,tsx}", "test/**/*.{ts,tsx}"]) {
    for await (const file of new Bun.Glob(pattern).scan({ cwd: root })) {
      if (file.startsWith("apps/kabiro/src/platform/server-functions/")) continue;
      corpusChunks.push(stripComments(await readFile(resolve(root, file), "utf8")));
    }
  }
  const corpus = corpusChunks.join("\n");
  for (const file of sfFiles) {
    const clean = stripComments(await readFile(resolve(root, file), "utf8"));
    for (const match of clean.matchAll(/^export const (\w+)\s*=\s*createServerFn\b/gm)) {
      const name = match[1];
      if (name && !new RegExp(`\\b${name}\\b`).test(corpus)) {
        violations.push(`unused server function in ${file}: ${name}`);
      }
    }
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

      for (const match of clean.matchAll(/\b(?:export\s+)?const\s+([A-Z0-9_]+_TRANSITIONS)\b/g)) {
        if (match[1]) declaredTransitions.push({ file, name: match[1] });
      }
      if (
        file.startsWith("apps/kabiro/src/") &&
        (source.includes("Accessor") || source.includes("() =>"))
      ) {
        violations.push(...findSignalPropBagViolations(file, source));
      }
      violations.push(...findEmptyCatchViolations(file, source));
      violations.push(...findSuppressionViolations(file, source));
      violations.push(...findDeprecatedZodV3Violations(file, source));
      violations.push(...findAdvisoryLock32BitViolations(file, source));

      if (!file.includes("i18n/locales/")) {
        const lineCount = source.split("\n").length;
        if (lineCount > MAX_TS_FILE_LINES) {
          violations.push(`TS/TSX file LOC exceeds ${MAX_TS_FILE_LINES} (${lineCount}): ${file}`);
        }
      }

      if (file.startsWith("apps/kabiro/src/")) {
        violations.push(...findUnpooledCoordinationViolations(file, source));
        violations.push(...findBlobStoreInTransactionViolations(file, source));
        violations.push(...findLegacyTooltipViolations(file, source));
        violations.push(...findSolidErroredAccessorViolations(file, source));
        violations.push(...findUnmemoizedSolidEffectViolations(file, source));
        violations.push(...findMissingStaleCacheKeyViolations(file, source));
        violations.push(...findObjectKeyedShowViolations(file, source));
        violations.push(...findRawServerCallReadInEffectViolations(file, source));
        violations.push(...findUnboundedFormDataViolations(file, source));
        violations.push(...findUnsafeTokenCompareViolations(file, source));
        violations.push(...findOversizedClassAttributeViolations(file, source));
        violations.push(...findLifecycleTimerSprawlViolations(file, source));
        if (file.startsWith("apps/kabiro/src/coding/deploy-targets/")) {
          violations.push(...findUnsafeShellRunnerViolations(file, source));
        }
        if (file.startsWith("apps/kabiro/src/platform/server/")) {
          violations.push(...findNonApiAuthorizeViolations(file, source));
        }
        if (file.startsWith("apps/kabiro/src/platform/server-functions/")) {
          violations.push(...findFreshWriteAuthViolations(file, source));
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
        const isServerZeroOrWorkerState =
          file === "apps/kabiro/src/app/realtime/invalidation-hub.ts" ||
          file.endsWith("/worker-state.ts");
        const isBrowserFile =
          !isServerZeroOrWorkerState &&
          (file.endsWith(".tsx") ||
            file.startsWith("apps/kabiro/src/app/ui/") ||
            file.startsWith("apps/kabiro/src/app/desktop/") ||
            file.startsWith("apps/kabiro/src/app/navigation/") ||
            file.startsWith("apps/kabiro/src/app/realtime/") ||
            file.startsWith("apps/kabiro/src/shared/") ||
            file.endsWith("-state.ts") ||
            file.endsWith("/client.ts") ||
            file.endsWith("/voice-recorder.ts"));
        if (isBrowserFile && /\bsetInterval\s*\(/.test(clean)) {
          browserIntervals.add(file);
        }
      }
    }
  }

  for await (const file of new Bun.Glob("apps/kabiro/src/**/*.css").scan({ cwd: root })) {
    const source = await readFile(resolve(root, file), "utf8");
    violations.push(...findLegacyTooltipViolations(file, source));
    if (file.startsWith("apps/kabiro/src/app/styles/")) {
      violations.push(...findCssLayerDisplayOverrideViolations(file, source));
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
    const clean = stripComments(await readFile(resolve(root, file), "utf8"));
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
  if (existsSync(resolve(root, "deploy/agent-workbench"))) {
    violations.push("deploy/agent-workbench is forbidden (AGENTS.md: native Agents Studio only)");
  }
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

const MAX_NATIVE_SQL_LINES = 350;
const MAX_TINY_PROD_FILES = 38;
const MAX_FEATURE_DIR_FILES = 44;
const MAX_TEST_FIXTURE_FILES = 34;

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
  for await (const file of new Bun.Glob("packages/db/native/*.sql").scan({ cwd: root })) {
    const source = await readFile(resolve(root, file), "utf8");
    nativeLines += source.trimEnd().split("\n").length;
    if (/pg_advisory_xact_lock\([^)]*read-version:/i.test(source)) {
      violations.push(
        `project-wide read-version commit lock forbidden (use lock-free pg_notify): ${file}`,
      );
    }
    if (/\bkabiro\.(?:read_version|knowledge_page_outline)\b/.test(source)) {
      violations.push(`retired projection shadow table referenced in native SQL: ${file}`);
    }
  }
  if (nativeLines > MAX_NATIVE_SQL_LINES) {
    violations.push(
      `packages/db/native/*.sql total LOC exceeds ratchet ${MAX_NATIVE_SQL_LINES} (${nativeLines})`,
    );
  }
  for await (const file of new Bun.Glob("packages/db/src/schema/*.ts").scan({ cwd: root })) {
    const source = await readFile(resolve(root, file), "utf8");
    violations.push(...findMissingMetaJsonbCheckViolations(file, source));
  }
}

export async function checkHygiene() {
  const violations: string[] = [];
  await Promise.all([
    checkUnusedDependencies(violations),
    checkStaleLanesEntries(violations),
    checkUnitTestContracts(violations),
    checkI18nLocales(violations),
    checkCSSTokenLiveness(violations),
    checkControlsCSSSingleImport(violations),
    checkUnusedServerFunctions(violations),
    checkTSProductHygiene(violations),
    checkGoHygiene(violations),
    checkTestAndSpecBoundaries(violations),
    checkBiomeComplexityRatchet(violations),
    checkAgentsStudioBoundaries(violations),
    checkAppRootBoundary(violations),
    checkDockerfilePinning(violations),
    checkDatabaseHygiene(violations),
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
