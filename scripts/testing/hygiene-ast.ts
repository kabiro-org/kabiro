import ts from "typescript";

export const MAX_SIGNAL_PROP_BAG = 15;
export const MAX_TS_FILE_LINES = 900;
export const MAX_GO_FILE_LINES = 600;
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
      if (/\b(?:Source)?Accessor\s*</.test(member.type.getText(syntax))) count += 1;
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

export function findUnpooledCoordinationViolations(file: string, source: string): string[] {
  const clean = stripComments(source);
  if (/\.\s*coordination\s*\(\s*\)/.test(clean)) {
    return [
      `unpooled database.coordination() call forbidden (use withAdvisoryLock, withTryAdvisoryLock, or withCoordinationConnection from #db/client): ${file}`,
    ];
  }
  return [];
}

export function findUnsafeShellRunnerViolations(file: string, source: string): string[] {
  const clean = stripComments(source);
  const found: string[] = [];
  if (/\bBun\.spawn\s*\([\s\S]{0,600}\.\.\.\s*process\.env\b/.test(clean)) {
    found.push(
      `spreading ...process.env into Bun.spawn leaks control-plane secrets (use an explicit allowlisted env): ${file}`,
    );
  }
  if (
    /\b(?:sh|bash)\b|set -euo pipefail/.test(clean) &&
    /\$\{\s*JSON\.stringify\s*\(/.test(clean)
  ) {
    found.push(
      `JSON.stringify inside shell script interpolation allows command substitution (use POSIX single-quote escaping): ${file}`,
    );
  }
  return found;
}

export function findNonApiAuthorizeViolations(file: string, source: string): string[] {
  const syntax = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  function inspectNode(node: ts.Node) {
    if (
      ts.isFunctionDeclaration(node) ||
      ts.isArrowFunction(node) ||
      ts.isFunctionExpression(node) ||
      ts.isMethodDeclaration(node)
    ) {
      const body = node.body ? stripComments(node.body.getText(syntax)) : "";
      if (/\\?\/runtime\\?\//.test(body) && /\bauthorizeAPI\s*\(/.test(body)) {
        found.push(
          `authorizeAPI() only checks /api/* routes and must never guard /runtime/* routes (use requireRuntime): ${file}`,
        );
        return;
      }
    }
    ts.forEachChild(node, inspectNode);
  }
  inspectNode(syntax);
  return found;
}

const FRESH_AUTH_SERVER_FUNCTIONS = new Set([
  "saveModelConnection",
  "saveEnvironment",
  "saveProjectDeployTarget",
  "addSSHKey",
  "removeSSHKey",
  "saveIdentityConfiguration",
  "saveProjectMember",
  "createAccount",
  "createReleaseAccess",
  "rotateReleaseAccess",
]);

export function findFreshWriteAuthViolations(file: string, source: string): string[] {
  const syntax = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  for (const statement of syntax.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const decl of statement.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name) || !FRESH_AUTH_SERVER_FUNCTIONS.has(decl.name.text)) continue;
      const body = decl.initializer?.getText(syntax) ?? "";
      if (!/\bkabiroFreshWrite\s*\(/.test(body)) {
        found.push(
          `sensitive server function ${decl.name.text} must use kabiroFreshWrite instead of kabiroWrite: ${file}`,
        );
      }
    }
  }
  return found;
}

export function findLegacyTooltipViolations(file: string, source: string): string[] {
  const clean = stripComments(source);
  if (/\bdata-tooltip\b/.test(clean)) {
    return [
      `legacy CSS data-tooltip attribute forbidden (use accessible data-tip with SmartTooltipHost): ${file}`,
    ];
  }
  return [];
}

export function findBrowserGatewayRootExecViolations(file: string, source: string): string[] {
  const lines = source.split("\n");
  const found: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (!/^func\s/.test(line)) continue;
    // Skip methods on desktopX11Recorder, which runs exclusively inside the unprivileged UID 1000 worker.
    if (/\bdesktopX11Recorder\b/.test(line)) continue;
    let depth = 0;
    let started = false;
    let end = i;
    for (let j = i; j < lines.length; j++) {
      const stripped = (lines[j] ?? "").replace(/"(?:\\.|[^"\\])*"|`[^`]*`|\/\/.*$/g, "");
      for (const ch of stripped) {
        if (ch === "{") {
          depth += 1;
          started = true;
        } else if (ch === "}") {
          depth -= 1;
        }
      }
      if (started && depth <= 0) {
        end = j;
        break;
      }
    }
    const fnBody = lines.slice(i, end + 1).join("\n");
    if (
      /\bexec\.Command(?:Context)?\s*\(/.test(fnBody) &&
      !/\b(?:prepareNativeBrowserProcess|prepareDesktopProcess)\s*\(/.test(fnBody)
    ) {
      found.push(
        `browser gateway exec.Command without privilege drop (prepareNativeBrowserProcess/prepareDesktopProcess): ${file}:${i + 1}`,
      );
    }
    i = end;
  }
  return found;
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
