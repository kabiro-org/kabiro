import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import ts from "typescript";
import { heavyUnitFiles, laneExceptionSets } from "./lanes";

const root = resolve(import.meta.dir, "../..");

// Ratchet-locked legacy allowlists: no new entries may be added, and removing a legacy
// file requires deleting its entry here so the debt only shrinks over time.
const legacySubBarrelAPIs = new Set([
  "apps/kabiro/src/agent/runtime-api.ts",
  "apps/kabiro/src/agent/turns-api.ts",
  "apps/kabiro/src/attachments/tools-api.ts",
  "apps/kabiro/src/mastra/runtime-api.ts",
  "apps/kabiro/src/mcp/library-api.ts",
  "apps/kabiro/src/project-agent/research-api.ts",
  "apps/kabiro/src/runtime/source-api.ts",
  "apps/kabiro/src/runtime/transport-api.ts",
  "apps/kabiro/src/workspace/source-api.ts",
]);

const legacyControllerForgeInstantiations = new Set([
  "apps/kabiro/src/change/controller.ts",
  "apps/kabiro/src/delivery/controller.ts",
  "apps/kabiro/src/knowledge/controller.ts",
  "apps/kabiro/src/runtime/controller.ts",
]);

const legacyIntegrationPlaywrightFiles = new Set([
  "test/integration/developer-ide-edge.test.ts",
  "test/integration/forge-access.test.ts",
  "test/integration/server-functions.test.ts",
  "test/integration/starter-preview-auth.test.ts",
]);

const legacyRawTextInputFiles = new Set([
  "apps/kabiro/src/access/fresh-authentication.tsx",
  "apps/kabiro/src/access/identity-settings.tsx",
  "apps/kabiro/src/access/password-change.tsx",
  "apps/kabiro/src/access/profile-settings.tsx",
  "apps/kabiro/src/access/settings.tsx",
  "apps/kabiro/src/conversation-components.tsx",
  "apps/kabiro/src/editor/document-link-editor.tsx",
  "apps/kabiro/src/environments/controls.tsx",
  "apps/kabiro/src/environments/variable-row.tsx",
  "apps/kabiro/src/inbox/ticket-people.tsx",
  "apps/kabiro/src/knowledge/wiki-search.tsx",
  "apps/kabiro/src/mcp/library-detail.tsx",
  "apps/kabiro/src/mcp/library-editor.tsx",
  "apps/kabiro/src/mcp/library-gallery.tsx",
  "apps/kabiro/src/models/connection-credentials.tsx",
  "apps/kabiro/src/models/role-settings-card.tsx",
  "apps/kabiro/src/monitoring/settings-hook-editor.tsx",
  "apps/kabiro/src/monitoring/settings-secret-view.tsx",
  "apps/kabiro/src/project-agents/agent-studio-detail.tsx",
  "apps/kabiro/src/releases/settings-access.tsx",
  "apps/kabiro/src/releases/settings-dialogs.tsx",
  "apps/kabiro/src/releases/settings-publish.tsx",
  "apps/kabiro/src/repository-mirrors/mirror-form.tsx",
  "apps/kabiro/src/runtime-workspace.tsx",
  "apps/kabiro/src/setup/panel.tsx",
  "apps/kabiro/src/sign-in.tsx",
  "apps/kabiro/src/skills/import-panel.tsx",
  "apps/kabiro/src/skills/library-header.tsx",
  "apps/kabiro/src/skills/revision-editor.tsx",
  "apps/kabiro/src/tickets/epic-controls.tsx",
  "apps/kabiro/src/tickets/ticket-board.tsx",
  "apps/kabiro/src/tickets/ticket-planning-editor.tsx",
  "apps/kabiro/src/tickets/ticket-secondary-actions.tsx",
  "apps/kabiro/src/usage/contract-prices.tsx",
  "apps/kabiro/src/usage/settings.tsx",
]);

const MAX_SIGNAL_PROP_BAG = 15;

function stripComments(source: string) {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:\\])\/\/[^\n]*/g, "$1");
}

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
    if (!imported.has(dep)) {
      violations.push(`unused dependency in package.json: ${dep}`);
    }
  }
}

async function checkStaleLanesEntries(violations: string[]) {
  for (const { name, suffix, entries } of laneExceptionSets) {
    for (const item of entries) {
      const target = resolve(root, "test/integration", `${item}${suffix}`);
      if (!existsSync(target)) {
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
  const localeDir = resolve(root, "apps/kabiro/src/i18n/locales");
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
  if (nonLocaleSources.length === 0) {
    violations.push("i18n check scanned 0 source files");
    return;
  }
  const corpus = nonLocaleSources.join("\n");

  for (const deRel of deFiles) {
    const expectedEn = deRel.replace(/^de\//, "en/");
    if (!enFiles.includes(expectedEn)) {
      violations.push(`orphan German locale file without English counterpart: ${deRel}`);
    }
  }

  for (const rel of enFiles) {
    const ns = rel.slice("en/".length, -".ts".length);
    const deRel = rel.replace(/^en\//, "de/");
    const enPath = resolve(localeDir, rel);
    const dePath = resolve(localeDir, deRel);
    if (!existsSync(dePath)) {
      violations.push(`missing German locale file for ${rel}`);
      continue;
    }
    const enKeys = new Set(
      [...(await readFile(enPath, "utf8")).matchAll(/^\s{2}([a-zA-Z0-9_]+)\s*:/gm)].map(
        (m) => m[1] ?? "",
      ),
    );
    const deKeys = new Set(
      [...(await readFile(dePath, "utf8")).matchAll(/^\s{2}([a-zA-Z0-9_]+)\s*:/gm)].map(
        (m) => m[1] ?? "",
      ),
    );
    if (enKeys.size === 0) {
      violations.push(`i18n locale file parsed 0 keys: ${rel}`);
      continue;
    }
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
  const tokensPath = resolve(root, "apps/kabiro/src/tokens.css");
  const tokensCSS = stripComments(await readFile(tokensPath, "utf8"));
  const declared = new Set<string>();
  const tokenDeps = new Map<string, Set<string>>();
  for (const match of tokensCSS.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)) {
    const name = match[1];
    const value = match[2] ?? "";
    if (!name) continue;
    declared.add(name);
    let deps = tokenDeps.get(name);
    if (!deps) {
      deps = new Set();
      tokenDeps.set(name, deps);
    }
    for (const ref of value.matchAll(/var\(\s*(--[a-z0-9-]+)/g)) {
      if (ref[1]) deps.add(ref[1]);
    }
  }
  if (declared.size === 0) {
    violations.push("CSS token check found 0 tokens in tokens.css");
    return;
  }

  const usedExternal = new Set<string>();
  let scanned = 0;
  for await (const file of new Bun.Glob("apps/kabiro/src/**/*.{css,ts,tsx}").scan({ cwd: root })) {
    if (file === "apps/kabiro/src/tokens.css" || /\.(?:test|spec)\.[cm]?tsx?$/.test(file)) continue;
    scanned += 1;
    const content = stripComments(await readFile(resolve(root, file), "utf8"));
    for (const match of content.matchAll(/--[a-z0-9-]+/g)) {
      if (match[0]) usedExternal.add(match[0]);
    }
  }
  if (scanned === 0) {
    violations.push("CSS token check scanned 0 product files");
    return;
  }

  // Propagate reachability from externally used tokens through tokens.css var() edges.
  const reachable = new Set<string>(usedExternal);
  const queue = [...usedExternal];
  for (let i = 0; i < queue.length; i++) {
    const current = queue[i];
    if (!current) continue;
    for (const dep of tokenDeps.get(current) ?? []) {
      if (!reachable.has(dep)) {
        reachable.add(dep);
        queue.push(dep);
      }
    }
  }

  for (const token of declared) {
    if (!reachable.has(token)) {
      violations.push(`unused CSS custom property in tokens.css: ${token}`);
    }
  }
}

export function findSignalPropBagViolations(file: string, source: string): string[] {
  const syntax = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  function countAccessors(members: ts.NodeArray<ts.TypeElement>): number {
    let count = 0;
    for (const member of members) {
      if (!ts.isPropertySignature(member) || !member.type) continue;
      if (/\bAccessor\s*</.test(member.type.getText(syntax))) count += 1;
    }
    return count;
  }
  function visit(node: ts.Node) {
    if (ts.isInterfaceDeclaration(node)) {
      const count = countAccessors(node.members);
      if (count > MAX_SIGNAL_PROP_BAG) {
        found.push(
          `signal prop-bag exceeds ${MAX_SIGNAL_PROP_BAG} Accessor props (${count}) in ${file}: ${node.name.text} (use Solid context/store near consumers)`,
        );
      }
    } else if (ts.isTypeLiteralNode(node)) {
      const count = countAccessors(node.members);
      if (count > MAX_SIGNAL_PROP_BAG) {
        const parentName = ts.isTypeAliasDeclaration(node.parent)
          ? node.parent.name.text
          : `line ${syntax.getLineAndCharacterOfPosition(node.getStart(syntax)).line + 1}`;
        found.push(
          `signal prop-bag exceeds ${MAX_SIGNAL_PROP_BAG} Accessor props (${count}) in ${file}: ${parentName} (use Solid context/store near consumers)`,
        );
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(syntax);
  return found;
}

export function findTestContractViolations(file: string, source: string): string[] {
  const clean = stripComments(source);
  const found: string[] = [];
  if (
    /\b\w+\.(?:startsWith|includes)\(\s*["'`][^"'`]*(?:"(?:kabiro|auth)"\."|(?:FROM|UPDATE|INSERT INTO|DELETE FROM)\s+"?kabiro"?\.)/i.test(
      clean,
    )
  ) {
    found.push(
      `raw-SQL-string mock DB forbidden in unit test (use real PG integration test): ${file}`,
    );
  }
  if (/(?:prompt|messages|instructions)\s*\.\s*(?:includes|match|startsWith)\s*\(/.test(clean)) {
    found.push(`prompt-substring mock LLM forbidden in unit test: ${file}`);
  }
  if (/readFile(?:Sync)?\([^)]*\.(?:css|tsx)["'`]/.test(clean)) {
    found.push(`static CSS/TSX source-file grep forbidden in unit test: ${file}`);
  }
  return found;
}

async function checkControlsCSSSingleImport(violations: string[]) {
  const stylePath = resolve(root, "apps/kabiro/src/style.css");
  const styleContent = stripComments(await readFile(stylePath, "utf8"));
  if (!/@import\s+["']\.\/ui\/controls\.css["']/.test(styleContent)) {
    violations.push("apps/kabiro/src/style.css must import ./ui/controls.css");
  }
  for await (const file of new Bun.Glob("apps/kabiro/src/**/*.{css,ts,tsx}").scan({ cwd: root })) {
    if (file === "apps/kabiro/src/style.css" || /\.(?:test|spec)\.[cm]?tsx?$/.test(file)) continue;
    const clean = stripComments(await readFile(resolve(root, file), "utf8"));
    if (/(?:@import|from|import)\s+["'][^"']*ui\/controls\.css["']/.test(clean)) {
      violations.push(
        `ui/controls.css must only be imported once by apps/kabiro/src/style.css (found in ${file})`,
      );
    }
  }
}

async function checkUnusedServerFunctions(violations: string[]) {
  const sfFiles = [
    ...new Bun.Glob("apps/kabiro/src/server-functions/*.ts").scanSync({ cwd: root }),
  ].filter(
    (file) =>
      !/(?:context|entry|endpoint|result|shared-reads)\.ts$/.test(file) &&
      !file.endsWith(".test.ts"),
  );
  if (sfFiles.length === 0) {
    violations.push("server-function liveness check found 0 server-function modules");
    return;
  }
  const corpusChunks: string[] = [];
  for (const pattern of ["apps/kabiro/src/**/*.{ts,tsx}", "test/**/*.{ts,tsx}"]) {
    for await (const file of new Bun.Glob(pattern).scan({ cwd: root })) {
      if (file.startsWith("apps/kabiro/src/server-functions/")) continue;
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

async function checkSubBarrelAPIs(violations: string[]) {
  const found = new Set<string>();
  for await (const file of new Bun.Glob("apps/kabiro/src/**/*-api.ts").scan({ cwd: root })) {
    found.add(file);
    if (!legacySubBarrelAPIs.has(file)) {
      violations.push(
        `new *-api.ts sub-barrel forbidden (use a single api.ts per feature): ${file}`,
      );
    }
  }
  for (const legacy of legacySubBarrelAPIs) {
    if (!found.has(legacy)) {
      violations.push(`stale legacySubBarrelAPIs entry in hygiene.ts: ${legacy}`);
    }
  }
}

async function checkTransitionsTables(violations: string[]) {
  const declared: Array<{ file: string; name: string }> = [];
  const productSources: Array<{ file: string; clean: string }> = [];
  for (const pattern of ["apps/kabiro/src/**/*.ts", "packages/*/src/**/*.ts"]) {
    for await (const file of new Bun.Glob(pattern).scan({ cwd: root })) {
      if (/\.(?:test|spec)\.ts$/.test(file)) continue;
      const clean = stripComments(await readFile(resolve(root, file), "utf8"));
      productSources.push({ file, clean });
      for (const match of clean.matchAll(/\b(?:export\s+)?const\s+([A-Z0-9_]+_TRANSITIONS)\b/g)) {
        if (match[1]) declared.push({ file, name: match[1] });
      }
    }
  }
  for (const { file, name } of declared) {
    const refRe = new RegExp(`\\b${name}\\b`, "g");
    let refs = 0;
    for (const source of productSources) {
      const matches = source.clean.match(refRe);
      if (matches) refs += matches.length;
    }
    if (refs <= 1) {
      violations.push(`write-only transitions table in ${file}: ${name}`);
    }
  }
}

async function checkSignalPropBags(violations: string[]) {
  for await (const file of new Bun.Glob("apps/kabiro/src/**/*.{ts,tsx}").scan({ cwd: root })) {
    if (/\.(?:test|spec)\.tsx?$/.test(file)) continue;
    const source = await readFile(resolve(root, file), "utf8");
    if (!source.includes("Accessor")) continue;
    violations.push(...findSignalPropBagViolations(file, source));
  }
}

async function checkControllerClientInstantiation(violations: string[]) {
  const found = new Set<string>();
  for await (const file of new Bun.Glob("apps/kabiro/src/*/controller*.ts").scan({ cwd: root })) {
    if (/\.(?:test|spec)\.ts$/.test(file)) continue;
    const clean = stripComments(await readFile(resolve(root, file), "utf8"));
    if (/\bcreateForgejoClient\s*\(/.test(clean)) {
      found.add(file);
      if (!legacyControllerForgeInstantiations.has(file)) {
        violations.push(
          `controller must receive shared Forgejo client from server wiring instead of calling createForgejoClient(): ${file}`,
        );
      }
    }
  }
  for (const legacy of legacyControllerForgeInstantiations) {
    if (!found.has(legacy)) {
      violations.push(`stale legacyControllerForgeInstantiations entry in hygiene.ts: ${legacy}`);
    }
  }
}

async function checkFixtureAndIntegrationTestBoundaries(violations: string[]) {
  for await (const file of new Bun.Glob("test/fixtures/**/*.{test,spec}.ts").scan({ cwd: root })) {
    violations.push(`unit tests for test fixtures/harnesses are forbidden: ${file}`);
  }
  const foundPlaywright = new Set<string>();
  for await (const file of new Bun.Glob("test/integration/**/*.test.ts").scan({ cwd: root })) {
    const clean = stripComments(await readFile(resolve(root, file), "utf8"));
    if (/from\s+["'](?:@playwright\/test|playwright)["']/.test(clean)) {
      foundPlaywright.add(file);
      if (!legacyIntegrationPlaywrightFiles.has(file)) {
        violations.push(
          `browser tests belong in test/browser/*.spec.ts, not test/integration/: ${file}`,
        );
      }
    }
    if (/\.setContent\s*\(|data:text\/html/.test(clean)) {
      violations.push(`synthetic HTML harness forbidden in test/integration/: ${file}`);
    }
  }
  for (const legacy of legacyIntegrationPlaywrightFiles) {
    if (!foundPlaywright.has(legacy)) {
      violations.push(`stale legacyIntegrationPlaywrightFiles entry in hygiene.ts: ${legacy}`);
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

export function hasRawTextInputElement(source: string): boolean {
  const clean = stripComments(source);
  for (const match of clean.matchAll(/<input\b[^>]*>/gs)) {
    const tag = match[0] ?? "";
    if (/type\s*=\s*["'](?:file|checkbox|radio|range|hidden|color)["']/.test(tag)) continue;
    return true;
  }
  return false;
}

async function checkRawTextInputControls(violations: string[]) {
  const found = new Set<string>();
  for await (const file of new Bun.Glob("apps/kabiro/src/**/*.tsx").scan({ cwd: root })) {
    if (file.startsWith("apps/kabiro/src/ui/") || /\.(?:test|spec)\.tsx$/.test(file)) continue;
    const source = await readFile(resolve(root, file), "utf8");
    if (hasRawTextInputElement(source)) {
      found.add(file);
      if (!legacyRawTextInputFiles.has(file)) {
        violations.push(
          `raw <input> text/search control forbidden (use Kabiro's Input wrapper from apps/kabiro/src/ui/input): ${file}`,
        );
      }
    }
  }
  for (const legacy of legacyRawTextInputFiles) {
    if (!found.has(legacy)) {
      violations.push(`stale legacyRawTextInputFiles entry in hygiene.ts: ${legacy}`);
    }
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
    checkSubBarrelAPIs(violations),
    checkTransitionsTables(violations),
    checkSignalPropBags(violations),
    checkControllerClientInstantiation(violations),
    checkFixtureAndIntegrationTestBoundaries(violations),
    checkAgentsStudioBoundaries(violations),
    checkRawTextInputControls(violations),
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
