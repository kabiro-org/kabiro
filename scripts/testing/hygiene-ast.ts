import ts from "typescript";

export const MAX_SIGNAL_PROP_BAG = 15;
export const MAX_TS_FILE_LINES = 500;
export const MAX_TS_FUNCTION_LINES = 120;
export const MAX_SOLID_COMPONENT_LINES = 250;
export const MAX_GO_FILE_LINES = 500;
export const MAX_GO_FUNCTION_LINES = 120;
export const MAX_BROWSER_SPEC_LINES = 500;

export function stripComments(source: string) {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:\\])\/\/[^\n]*/g, "$1");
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

export function hasRawTextInputElement(source: string): boolean {
  const clean = stripComments(source);
  for (const match of clean.matchAll(/<input\b[^>]*>/gs)) {
    const tag = match[0] ?? "";
    if (/type\s*=\s*["'](?:file|checkbox|radio|range|hidden|color)["']/.test(tag)) continue;
    return true;
  }
  return false;
}

export function hasRawSelectElement(source: string): boolean {
  return /<select\b/.test(stripComments(source));
}

export function hasRawTextareaElement(source: string): boolean {
  return /<textarea\b/.test(stripComments(source));
}

export function hasControlledInputOnInput(source: string): boolean {
  const clean = stripComments(source);
  for (const match of clean.matchAll(/<(?:Input|Textarea)\b[\s\S]*?\/>/g)) {
    const tag = match[0] ?? "";
    if (/\bonInput\s*=/.test(tag) && !/\bonValueChange\s*=/.test(tag)) return true;
  }
  return false;
}

export function findMaxExcessiveTSFunctionLines(file: string, source: string): number {
  const syntax = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const isTsx = file.endsWith(".tsx");
  let maxExcess = 0;
  function visit(node: ts.Node) {
    if (
      ts.isFunctionDeclaration(node) ||
      ts.isMethodDeclaration(node) ||
      (ts.isArrowFunction(node) &&
        ts.isVariableDeclaration(node.parent) &&
        ts.isIdentifier(node.parent.name)) ||
      (ts.isFunctionExpression(node) &&
        ts.isVariableDeclaration(node.parent) &&
        ts.isIdentifier(node.parent.name))
    ) {
      let name = "(anonymous)";
      if (ts.isFunctionDeclaration(node) && node.name) name = node.name.text;
      else if (ts.isMethodDeclaration(node) && node.name) name = node.name.getText(syntax);
      else if (ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name))
        name = node.parent.name.text;
      const start = syntax.getLineAndCharacterOfPosition(node.getStart(syntax)).line;
      const end = syntax.getLineAndCharacterOfPosition(node.getEnd()).line;
      const length = end - start + 1;
      const limit =
        isTsx && /^[A-Z]/.test(name) ? MAX_SOLID_COMPONENT_LINES : MAX_TS_FUNCTION_LINES;
      if (length > limit && length > maxExcess) maxExcess = length;
    }
    ts.forEachChild(node, visit);
  }
  visit(syntax);
  return maxExcess;
}

export function findMaxExcessiveGoFunctionLines(source: string): number {
  const lines = source.split("\n");
  let maxFn = 0;
  for (let i = 0; i < lines.length; i++) {
    if (!/^func\s/.test(lines[i] ?? "")) continue;
    let depth = 0;
    let started = false;
    for (let j = i; j < lines.length; j++) {
      const line = (lines[j] ?? "").replace(/"(?:\\.|[^"\\])*"|`[^`]*`|\/\/.*$/g, "");
      for (const ch of line) {
        if (ch === "{") {
          depth += 1;
          started = true;
        } else if (ch === "}") {
          depth -= 1;
        }
      }
      if (started && depth <= 0) {
        const length = j - i + 1;
        if (length > MAX_GO_FUNCTION_LINES && length > maxFn) maxFn = length;
        break;
      }
    }
  }
  return maxFn;
}

export function findEmptyCatchViolations(file: string, source: string): string[] {
  const syntax = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const found: string[] = [];
  function visit(node: ts.Node) {
    if (ts.isCatchClause(node) && node.block.statements.length === 0) {
      const blockText = source.slice(node.block.getStart(syntax), node.block.getEnd());
      const hasRationaleComment = /\/\/|\/\*/.test(blockText);
      if (!hasRationaleComment) {
        const line = syntax.getLineAndCharacterOfPosition(node.getStart(syntax)).line + 1;
        found.push(`empty catch {} block forbidden without rationale comment: ${file}:${line}`);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(syntax);
  return found;
}

export function findSuppressionViolations(file: string, source: string): string[] {
  const found: string[] = [];
  const lines = source.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (/(?:\/\/|\/\*)\s*@ts-ignore\b/.test(line)) {
      found.push(
        `@ts-ignore is forbidden (fix types or use justified @ts-expect-error): ${file}:${i + 1}`,
      );
    }
    const biomeIgnore = /biome-ignore\s+([^*\n]+)/.exec(line);
    if (biomeIgnore) {
      const body = (biomeIgnore[1] ?? "").replace(/\*\/.*$/, "").trim();
      const colonIndex = body.indexOf(":");
      const reason = colonIndex >= 0 ? body.slice(colonIndex + 1).trim() : "";
      if (reason.length < 3) {
        found.push(`biome-ignore requires an explicit ": <reason>" explanation: ${file}:${i + 1}`);
      }
    }
  }
  return found;
}
