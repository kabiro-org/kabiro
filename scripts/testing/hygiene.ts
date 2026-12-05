import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { heavyUnitFiles, laneExceptionSets } from "./lanes";

const root = resolve(import.meta.dir, "../..");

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

async function checkRawSQLMockTests(violations: string[]) {
  const rawSQLMockPattern =
    /\b\w+\.(?:startsWith|includes)\(\s*["'`][^"'`]*(?:"(?:kabiro|auth)"\."|(?:FROM|UPDATE|INSERT INTO|DELETE FROM)\s+"?kabiro"?\.)/i;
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
      if (rawSQLMockPattern.test(content)) {
        violations.push(
          `raw-SQL-string mock DB forbidden in unit test (use real PG integration test): ${file}`,
        );
      }
    }
  }
  if (scanned === 0) violations.push("raw-SQL mock check scanned 0 test files");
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

export async function checkHygiene() {
  const violations: string[] = [];
  await Promise.all([
    checkUnusedDependencies(violations),
    checkStaleLanesEntries(violations),
    checkRawSQLMockTests(violations),
    checkI18nLocales(violations),
    checkCSSTokenLiveness(violations),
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
