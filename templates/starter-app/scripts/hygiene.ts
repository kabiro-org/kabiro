import { readdirSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import ts from "typescript";

const root = resolve(import.meta.dirname, "..");

const REMOVED_SOLID_SUBPATHS = new Set([
  "solid-js/web",
  "solid-js/store",
  "solid-js/h",
  "solid-js/html",
  "solid-js/universal",
]);

const REMOVED_SOLID_EXPORTS = new Set([
  "onMount",
  "Suspense",
  "ErrorBoundary",
  "Index",
  "mergeProps",
  "splitProps",
]);

const START_ONLY_EXPORTS = new Set([
  "createServerFn",
  "createMiddleware",
  "createStart",
  "useServerFn",
]);

type HygieneRule = (file: string, source: string, syntax: ts.SourceFile) => string[];

function collectSourceFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      if (["node_modules", "dist", ".output", ".tanstack"].includes(entry.name)) continue;
      results.push(...collectSourceFiles(full));
    } else if (
      entry.isFile() &&
      /\.[cm]?tsx?$/.test(entry.name) &&
      entry.name !== "routeTree.gen.ts"
    ) {
      results.push(full);
    }
  }
  return results;
}

function checkSolidAndStartImports(file: string, _source: string, syntax: ts.SourceFile): string[] {
  const violations: string[] = [];
  for (const stmt of syntax.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const spec = stmt.moduleSpecifier.text;
    const line = syntax.getLineAndCharacterOfPosition(stmt.getStart(syntax)).line + 1;
    if (REMOVED_SOLID_SUBPATHS.has(spec)) {
      violations.push(
        `${file}:${line}: removed Solid 1.x subpath "${spec}" (import from "@solidjs/web" or "solid-js")`,
      );
    }
    const bindings = stmt.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    for (const el of bindings.elements) {
      const imported = (el.propertyName ?? el.name).text;
      if (spec === "solid-js" && REMOVED_SOLID_EXPORTS.has(imported)) {
        violations.push(
          `${file}:${line}: removed Solid 1.x export "${imported}" (use Solid 2.0 APIs: onSettled, <Loading>, <Errored>, <For>)`,
        );
      }
      if (spec === "@tanstack/solid-router" && START_ONLY_EXPORTS.has(imported)) {
        violations.push(
          `${file}:${line}: import "${imported}" from "@tanstack/solid-start", not "@tanstack/solid-router"`,
        );
      }
    }
  }
  return violations;
}

function checkSuppressionsAndEmptyCatches(
  file: string,
  source: string,
  syntax: ts.SourceFile,
): string[] {
  const violations: string[] = [];
  const lines = source.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (/(?:\/\/|\/\*)\s*@ts-ignore\b/.test(lines[i] ?? "")) {
      violations.push(
        `${file}:${i + 1}: @ts-ignore is forbidden (fix types or use justified @ts-expect-error)`,
      );
    }
  }
  function visit(node: ts.Node) {
    if (ts.isCatchClause(node) && node.block.statements.length === 0) {
      const text = source.slice(node.block.getStart(syntax), node.block.getEnd());
      if (!/\/\/|\/\*/.test(text)) {
        const line = syntax.getLineAndCharacterOfPosition(node.getStart(syntax)).line + 1;
        violations.push(`${file}:${line}: empty catch {} requires an explicit rationale comment`);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(syntax);
  return violations;
}

// Add project-specific architectural and hygiene guardrails here as the codebase evolves.
const RULES: readonly HygieneRule[] = [checkSolidAndStartImports, checkSuppressionsAndEmptyCatches];

const files = collectSourceFiles(resolve(root, "src"));
const violations: string[] = [];
for (const absolute of files) {
  const rel = relative(root, absolute).replaceAll("\\", "/");
  const source = readFileSync(absolute, "utf8");
  const syntax = ts.createSourceFile(
    rel,
    source,
    ts.ScriptTarget.Latest,
    true,
    rel.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  for (const rule of RULES) violations.push(...rule(rel, source, syntax));
}

if (violations.length > 0) {
  for (const violation of violations) console.error(`hygiene: ${violation}`);
  process.exit(1);
}
console.log(`hygiene: ${files.length} files checked, 0 violations`);
