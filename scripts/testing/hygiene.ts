import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type ts from "typescript";
import * as ast from "./hygiene-ast";
import { heavyUnitFiles, laneExceptionSets } from "./lanes";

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
  "apps/kabiro/src/app/ui/wait-elapsed.ts",
  "apps/kabiro/src/integrations/voice/voice-recorder.ts",
]);

const MAX_NATIVE_SQL_LINES = 6;
const MAX_PG_TRIGGERS = 0;
const MAX_CREATE_EFFECT = 1;
const MAX_CREATE_CHANGE_EFFECT = 29;
const MAX_FOR_UPDATE_LOCKS = 2;
const MAX_FOR_SHARE_LOCKS = 0;
const MAX_ADVISORY_LOCKS = 1;
const RETIRED_SCHEMA_KEYS_RE =
  /\b(?:parentConnectorTokenHash|mcpObservations|codingTerminalOutcome|systemArchitecture|system_architecture|captureOtelPayloads|capture_otel_payloads|projectAgentRun|project_agent_run|projectAgentEvalResult|project_agent_eval_result|sessionCreatedAt|parentSha|createIntendedAt|sessionStopTurnId|firstHeadSha|reserved_bytes|reservedBytes|trashed_by|trashedBy|session_created_by|sessionCreatedBy|current_created_at|currentCreatedAt|connection_updated_at|connectionUpdatedAt|sourceOnlyStart|preview_desktop|previewDesktop|provision_intent|provisionIntent|staging_preview|stagingPreview)\b/;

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
    ast.findSolidModuleLevelSignalViolations,
    ast.findSolidContextUndefinedDefaultViolations,
    ast.findSolidNonReactiveDomHandlerViolations,
    ast.findSolidCleanupOnlyOnSettledViolations,
    ast.findSolidPropsDestructuringViolations,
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
        "deploy/theia-ide/test/**/*.test.ts",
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
  const enPath = resolve(localeDir, "en.json");
  const dePath = resolve(localeDir, "de.json");
  if (!existsSync(enPath)) return void violations.push("i18n check missing locales/en.json");
  if (!existsSync(dePath)) return void violations.push("i18n check missing locales/de.json");
  const enKeys = new Set(Object.keys(JSON.parse(await readFile(enPath, "utf8")) as object));
  const deKeys = new Set(Object.keys(JSON.parse(await readFile(dePath, "utf8")) as object));
  const corpus = appFiles
    .filter((e) => !e.file.includes("i18n/locales/"))
    .map((e) => e.clean)
    .join("\n");
  for (const key of enKeys) {
    if (!deKeys.has(key)) violations.push(`i18n key missing in de.json: ${key}`);
    if (
      key &&
      !corpus.includes(`"${key}"`) &&
      !corpus.includes(`'${key}'`) &&
      !corpus.includes(`\`${key}\``)
    )
      violations.push(`unused i18n key in en.json: ${key}`);
  }
  for (const key of deKeys)
    if (!enKeys.has(key)) violations.push(`extra i18n key in de.json not in en.json: ${key}`);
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
  violations.push(...ast.findUnboundedFormDataViolations(file, source));
  violations.push(...ast.findUnsafeTokenCompareViolations(file, source));
  violations.push(...ast.findSandboxedCspImgBeaconViolations(file, source));
  violations.push(...ast.findControllerModuleMutableCollectionViolations(file, source, syntax));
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
  let [createEffects, createChangeEffects, forUpdates, forShares, advisoryLocks] = [0, 0, 0, 0, 0];

  for (const e of prodFiles) {
    const { file, source, clean } = e;
    let parsed: ts.SourceFile | undefined;
    const syntax = () => (parsed ??= ast.parseTypeScriptSource(file, source));

    for (const m of clean.matchAll(/\b(?:export\s+)?const\s+([A-Z0-9_]+_TRANSITIONS)\b/g))
      if (m[1]) transitions.push({ file, name: m[1] });
    violations.push(...ast.findSuppressionViolations(file, source));
    violations.push(...ast.findAdvisoryLock32BitViolations(file, source));
    if (/\bsql\.unsafe\s*\(/.test(clean))
      violations.push(
        `sql.unsafe() is forbidden in production code (use parameterized SQL): ${file}`,
      );
    if (/\b(?:ownerToken|ownerExpiresAt|owner_token|owner_expires_at)\b/.test(clean))
      violations.push(
        `distributed ownerToken/ownerExpiresAt lease machinery is forbidden in production code: ${file}`,
      );
    if (
      RETIRED_SCHEMA_KEYS_RE.test(clean) ||
      /\b(?:bindingIntent|createAgentCommandIds|ensureOpenCodeMessageBoundary|assertOpenCodeSessionMatches|authorizeBrowserLease|createStartupDispatchGate|settleWikiSetupReadiness|serveFileGitCgi|prepareRuntimeRepository|GIT_HTTP_EXPORT_ALL|mentioned_user_ids|createBoundedReviewCache|decodeBuildBrowserCall|postWorkspaceSelection|getLiveQueryCache|registerDesktopWebMCP|createRegisterProjectInput|activeCitationMap|activeWikiPageMap|tableObserver|RestoreFocus|EnvironmentActionsMenu|sortAnchor|pendingComponents|openCodingOptions|implementationPreparation|correctionTarget|codingOptionsOpen|useKabiroReadConnection|spaceIconFor|BUSY_UPLOAD_MESSAGE|KABIRO_VOICE_REALTIME_URL|onRequestCustomReply|isImplementationPreparing)\b|http-backend|kabiro-backup|kabiro-review-changed|kabiro-ide-backend-module/.test(
        clean,
      )
    )
      violations.push(
        `retired dual-mirror / Byzantine internal-mTLS / client-journal / file-git-cgi machinery is forbidden in production code: ${file}`,
      );
    if (
      ((file.startsWith("packages/forge/src/") ||
        file === "apps/kabiro/src/platform/secrets/openbao.ts") &&
        /from\s+["']zod["']/.test(clean)) ||
      (file === "packages/runtime-kubernetes/src/substrate-control.ts" &&
        /\bconst\s+native(?:Actor|Snapshot|Tag)\s*=\s*z\./.test(clean))
    )
      violations.push(
        `Zod response validation is forbidden over trusted internal mTLS control planes: ${file}`,
      );
    if (/from\s+["']@ai-sdk\//.test(clean) || /import\s*\(\s*["']@ai-sdk\//.test(clean))
      violations.push(`@ai-sdk/* is forbidden in production code (use @opencode/ai): ${file}`);
    if (/\bdrizzleTransaction\b|\bDatabaseTransaction\b/.test(clean))
      violations.push(
        `drizzleTransaction/DatabaseTransaction is forbidden (use db.transaction + DbExecutor): ${file}`,
      );
    if (/import\s*\{[^}]*\bflush\b[^}]*\}\s*from\s*["']solid-js["']/.test(clean))
      violations.push(`Solid flush() hack is forbidden in production code: ${file}`);
    forUpdates +=
      clean.match(/FOR\s+(?:NO\s+KEY\s+)?UPDATE|\.for\(\s*"(?:no key )?update"/g)?.length ?? 0;
    forShares += clean.match(/FOR\s+(?:KEY\s+)?SHARE|\.for\(\s*"(?:key )?share"/g)?.length ?? 0;
    advisoryLocks += clean.match(/\bpg_advisory_(?:xact_)?lock\b/g)?.length ?? 0;

    if (!file.includes("i18n/locales/")) {
      const lines = source.split("\n").length;
      if (lines > ast.MAX_TS_FILE_LINES)
        violations.push(`TS/TSX file LOC exceeds ${ast.MAX_TS_FILE_LINES} (${lines}): ${file}`);
    }

    if (file.startsWith("apps/kabiro/src/")) {
      checkSingleAppFile(e, syntax, violations, browserIntervals);
      createEffects += clean.match(/\bcreateEffect\s*\(/g)?.length ?? 0;
      createChangeEffects += clean.match(/\bcreateChangeEffect\s*\(/g)?.length ?? 0;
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
    if (!existsSync(resolve(root, allowed)) || !browserIntervals.has(allowed))
      violations.push(`stale allowedBrowserIntervalFiles entry in hygiene.ts: ${allowed}`);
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
    violations.push(...ast.findGoPrivilegeHardeningViolations(file, source));
    violations.push(...findGoNumCPUViolations(file, source));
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
  const [integrations, fixtures, specs] = await Promise.all([
    loadGlob("test/integration/**/*.test.ts"),
    loadGlob("test/fixtures/**/*.ts"),
    loadGlob("test/browser/**/*.spec.ts"),
  ]);

  const foundPlaywright = new Set<string>();
  for (const file of integrations) {
    const clean = ast.stripComments(await readFile(resolve(root, file), "utf8"));
    if (/from\s+["'](?:@playwright\/test|playwright)["']/.test(clean)) {
      foundPlaywright.add(file);
      if (!backendPlaywrightIntegrationFiles.has(file))
        violations.push(
          `browser tests belong in test/browser/*.spec.ts, not test/integration/: ${file}`,
        );
    }
    if (/\.setContent\s*\(|data:text\/html/.test(clean))
      violations.push(`synthetic HTML harness forbidden in test/integration/: ${file}`);
    if (/\bsession_replication_role\b/.test(clean))
      violations.push(`trigger-era session_replication_role hack forbidden in tests: ${file}`);
    if (RETIRED_SCHEMA_KEYS_RE.test(clean))
      violations.push(`retired dropped DB column/JSONB key forbidden in tests: ${file}`);
  }
  for (const file of fixtures) {
    const clean = ast.stripComments(await readFile(resolve(root, file), "utf8"));
    if (RETIRED_SCHEMA_KEYS_RE.test(clean))
      violations.push(`retired dropped DB column/JSONB key forbidden in test fixtures: ${file}`);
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
