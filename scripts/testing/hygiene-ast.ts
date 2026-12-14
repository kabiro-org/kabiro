import ts from "typescript";

const MAX_SIGNAL_PROP_BAG = 15;
export const MAX_TS_FILE_LINES = 960;
export const MAX_GO_FILE_LINES = 600;
export const MAX_BROWSER_SPEC_LINES = 500;
const MAX_INLINE_CLASS_CHARS = 1400;
const MAX_LIFECYCLE_TIMERS = 6;

export function stripComments(source: string) {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:\\])\/\/[^\n]*/g, "$1");
}

type SyntaxInput = ts.SourceFile | (() => ts.SourceFile);

export function parseTypeScriptSource(file: string, source: string): ts.SourceFile {
  return ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
}

function resolveSyntax(file: string, source: string, syntax?: SyntaxInput): ts.SourceFile {
  if (!syntax) return parseTypeScriptSource(file, source);
  return typeof syntax === "function" ? syntax() : syntax;
}

function lineOf(syntax: ts.SourceFile, node: ts.Node): number {
  return syntax.getLineAndCharacterOfPosition(node.getStart(syntax)).line + 1;
}

function calleeName(node: ts.CallExpression): string {
  if (ts.isIdentifier(node.expression)) return node.expression.text;
  if (ts.isPropertyAccessExpression(node.expression)) return node.expression.name.text;
  return "";
}

function visitAst(root: ts.Node, onNode: (node: ts.Node) => boolean | undefined): void {
  function walk(node: ts.Node) {
    if (onNode(node) === false) return;
    ts.forEachChild(node, walk);
  }
  walk(root);
}

function isFunctionLike(node: ts.Node): node is ts.ArrowFunction | ts.FunctionExpression {
  return ts.isArrowFunction(node) || ts.isFunctionExpression(node);
}

function propertyNameText(name: ts.PropertyName | undefined): string | null {
  if (!name) return null;
  if (ts.isIdentifier(name) || ts.isStringLiteral(name)) return name.text;
  return null;
}

function collectImportedAliases(
  syntax: ts.SourceFile,
  moduleMatcher: string | RegExp,
  nameFilter?: (original: string) => boolean,
): { named: Set<string>; namespaces: Set<string> } {
  const named = new Set<string>();
  const namespaces = new Set<string>();
  for (const stmt of syntax.statements) {
    if (
      !ts.isImportDeclaration(stmt) ||
      !ts.isStringLiteral(stmt.moduleSpecifier) ||
      stmt.importClause?.isTypeOnly
    )
      continue;
    const spec = stmt.moduleSpecifier.text;
    const matched =
      typeof moduleMatcher === "string" ? spec === moduleMatcher : moduleMatcher.test(spec);
    if (!matched) continue;
    const bindings = stmt.importClause?.namedBindings;
    if (!bindings) continue;
    if (ts.isNamespaceImport(bindings)) {
      namespaces.add(bindings.name.text);
    } else if (ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) {
        if (el.isTypeOnly) continue;
        const original = (el.propertyName ?? el.name).text;
        if (!nameFilter || nameFilter(original)) named.add(el.name.text);
      }
    }
  }
  return { named, namespaces };
}

type CleanRegexRule = readonly [pattern: RegExp, message: (file: string) => string];

function matchCleanRegexRules(
  file: string,
  source: string,
  rules: readonly CleanRegexRule[],
): string[] {
  const clean = stripComments(source);
  return rules.flatMap(([re, msg]) => (re.test(clean) ? [msg(file)] : []));
}

export function findSignalPropBagViolations(
  file: string,
  source: string,
  syntaxInput?: SyntaxInput,
): string[] {
  if (!source.includes("Accessor") && !source.includes("() =>")) return [];
  const syntax = resolveSyntax(file, source, syntaxInput);
  const found: string[] = [];
  function countAccessors(members: ts.NodeArray<ts.TypeElement>): number {
    let count = 0;
    for (const member of members) {
      if (!ts.isPropertySignature(member) || !member.type) continue;
      if (/\b(?:Source)?Accessor\s*</.test(member.type.getText(syntax))) {
        count += 1;
      } else if (ts.isFunctionTypeNode(member.type) && member.type.parameters.length === 0) {
        const returnType = member.type.type.getText(syntax).trim();
        if (returnType !== "void" && !returnType.startsWith("Promise<")) {
          count += 1;
        }
      }
    }
    return count;
  }
  visitAst(syntax, (node) => {
    if (!ts.isInterfaceDeclaration(node) && !ts.isTypeLiteralNode(node)) return;
    const count = countAccessors(node.members);
    if (count <= MAX_SIGNAL_PROP_BAG) return;
    const label = ts.isInterfaceDeclaration(node)
      ? node.name.text
      : ts.isTypeAliasDeclaration(node.parent)
        ? node.parent.name.text
        : `line ${lineOf(syntax, node)}`;
    found.push(
      `signal prop-bag exceeds ${MAX_SIGNAL_PROP_BAG} Accessor props (${count}) in ${file}: ${label} (use Solid context/store near consumers)`,
    );
  });
  return found;
}

const TEST_CONTRACT_RULES: readonly CleanRegexRule[] = [
  [
    /\b\w+\.(?:startsWith|includes)\(\s*["'`][^"'`]*(?:"(?:kabiro|auth)"\."|(?:FROM|UPDATE|INSERT INTO|DELETE FROM)\s+"?kabiro"?\.)/i,
    (file) =>
      `raw-SQL-string mock DB forbidden in unit test (use real PG integration test): ${file}`,
  ],
  [
    /(?:prompt|messages|instructions)\s*\.\s*(?:includes|match|startsWith)\s*\(/,
    (file) => `prompt-substring mock LLM forbidden in unit test: ${file}`,
  ],
  [
    /readFile(?:Sync)?\([^)]*\.(?:css|tsx)["'`]/,
    (file) => `static CSS/TSX source-file grep forbidden in unit test: ${file}`,
  ],
];

export function findTestContractViolations(file: string, source: string): string[] {
  return matchCleanRegexRules(file, source, TEST_CONTRACT_RULES);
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

const FRESH_AUTH_SERVER_FUNCTIONS = new Set([
  "saveModelConnection",
  "saveEnvironment",
  "rotateProjectMonitoring",
  "addSSHKey",
  "removeSSHKey",
  "saveIdentityConfiguration",
  "saveProjectMember",
  "createAccount",
  "createReleaseAccess",
  "rotateReleaseAccess",
]);

export function findFreshWriteAuthViolations(
  file: string,
  source: string,
  syntaxInput?: SyntaxInput,
): string[] {
  let mentionsSensitive = false;
  for (const name of FRESH_AUTH_SERVER_FUNCTIONS) {
    if (source.includes(name)) {
      mentionsSensitive = true;
      break;
    }
  }
  if (!mentionsSensitive) return [];
  const syntax = resolveSyntax(file, source, syntaxInput);
  const found: string[] = [];
  for (const statement of syntax.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const decl of statement.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name) || !FRESH_AUTH_SERVER_FUNCTIONS.has(decl.name.text)) continue;
      const body = decl.initializer?.getText(syntax) ?? "";
      if (!/\bfreshWriteMiddleware\b/.test(body)) {
        found.push(
          `sensitive server function ${decl.name.text} must use freshWriteMiddleware instead of writeMiddleware: ${file}`,
        );
      }
    }
  }
  return found;
}

export function findBrowserGatewayRootExecViolations(file: string, source: string): string[] {
  const lines = source.split("\n");
  const found: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (!/^func\s/.test(line)) continue;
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
    const execCount = fnBody.match(/\bexec\.Command(?:Context)?\s*\(/g)?.length ?? 0;
    const dropCount =
      fnBody.match(/\b(?:prepareNativeBrowserProcess|prepareDesktopProcess)\s*\(/g)?.length ?? 0;
    if (execCount > 0 && dropCount < execCount) {
      found.push(
        `browser gateway exec.Command without privilege drop (${dropCount}/${execCount} prepared via prepareNativeBrowserProcess/prepareDesktopProcess): ${file}:${i + 1}`,
      );
    }
    i = end;
  }
  return found;
}

export function findGoPrivilegeHardeningViolations(file: string, source: string): string[] {
  const clean = stripComments(source);
  const found: string[] = [];
  if (
    /\bunix\.Prctl\s*\(\s*unix\.PR_SET_NO_NEW_PRIVS\b/.test(clean) &&
    !/\bsyscall\.AllThreadsSyscall6\s*\(\s*unix\.SYS_PRCTL\s*,\s*unix\.PR_SET_NO_NEW_PRIVS\b/.test(
      clean,
    )
  ) {
    found.push(
      `unix.Prctl(PR_SET_NO_NEW_PRIVS) only applies to one OS thread (use syscall.AllThreadsSyscall6): ${file}`,
    );
  }
  for (const match of clean.matchAll(/&syscall\.Credential\s*\{([^}]*)\}/g)) {
    const body = match[1] ?? "";
    if (!/\bGroups\s*:/.test(body)) {
      found.push(
        `syscall.Credential must explicitly set Groups (e.g. Groups: []uint32{}) to drop root supplementary groups: ${file}`,
      );
    }
  }
  return found;
}

const SOLID_ACCESSOR_CONSUMERS = new Set(["createEffect", "createChangeEffect", "createMemo"]);

function collectBindingIdentifiers(name: ts.BindingName, out = new Set<string>()): Set<string> {
  if (ts.isIdentifier(name)) out.add(name.text);
  else {
    for (const el of name.elements) {
      if (ts.isBindingElement(el)) collectBindingIdentifiers(el.name, out);
    }
  }
  return out;
}

function isAccessorTypeNode(typeNode: ts.TypeNode | undefined, syntax: ts.SourceFile): boolean {
  if (!typeNode) return false;
  if (ts.isFunctionTypeNode(typeNode)) return typeNode.parameters.length === 0;
  if (ts.isParenthesizedTypeNode(typeNode)) return isAccessorTypeNode(typeNode.type, syntax);
  if (ts.isUnionTypeNode(typeNode)) {
    return typeNode.types.some((member) => isAccessorTypeNode(member, syntax));
  }
  return /\b(?:Source)?Accessor\s*</.test(typeNode.getText(syntax));
}

function componentPropAcceptsAccessor(
  syntax: ts.SourceFile,
  componentName: string,
  propName: string,
): boolean {
  function checkParams(params: ts.NodeArray<ts.ParameterDeclaration>): boolean {
    const typeNode = params[0]?.type;
    if (!typeNode || !ts.isTypeLiteralNode(typeNode)) return false;
    for (const member of typeNode.members) {
      if (ts.isPropertySignature(member) && propertyNameText(member.name) === propName) {
        return isAccessorTypeNode(member.type, syntax);
      }
    }
    return false;
  }
  for (const stmt of syntax.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === componentName) {
      return checkParams(stmt.parameters);
    }
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.name.text === componentName && decl.initializer) {
          const init = unwrapExpression(decl.initializer);
          if (isFunctionLike(init)) {
            return checkParams(init.parameters);
          }
        }
      }
    }
  }
  return false;
}

function isNonReferenceIdentifier(node: ts.Identifier): boolean {
  const p = node.parent;
  if (!p) return false;
  if (ts.isPropertyAccessExpression(p) && p.name === node) return true;
  if (ts.isPropertyAssignment(p) && p.name === node) return true;
  if (ts.isJsxAttribute(p) && p.name === node) return true;
  if (ts.isBindingElement(p) && p.propertyName === node) return true;
  if (ts.isLabeledStatement(p) && p.label === node) return true;
  if (ts.isMethodDeclaration(p) && p.name === node) return true;
  if (ts.isParameter(p) && p.name === node) return true;
  if (ts.isVariableDeclaration(p) && p.name === node) return true;
  return false;
}

export function findSolidErroredAccessorViolations(
  file: string,
  source: string,
  syntaxInput?: SyntaxInput,
): string[] {
  if (!file.endsWith(".tsx") || !source.includes("<Errored")) return [];
  const syntax = resolveSyntax(file, source, syntaxInput);
  const found: string[] = [];

  function inspectFallback(node: ts.Node, errParam: string) {
    if (ts.isTypeNode(node)) return;
    if (isFunctionBoundary(node) && collectParamNames(node.parameters).has(errParam)) return;
    if (
      ts.isCatchClause(node) &&
      node.variableDeclaration &&
      collectBindingIdentifiers(node.variableDeclaration.name).has(errParam)
    ) {
      return;
    }
    if (ts.isBlock(node)) {
      for (const stmt of node.statements) {
        if (
          ts.isVariableStatement(stmt) &&
          stmt.declarationList.declarations.some((d) =>
            collectBindingIdentifiers(d.name).has(errParam),
          )
        ) {
          for (const decl of stmt.declarationList.declarations) {
            if (decl.initializer) inspectFallback(decl.initializer, errParam);
          }
          return;
        }
        inspectFallback(stmt, errParam);
      }
      return;
    }
    if (ts.isIdentifier(node) && node.text === errParam && !isNonReferenceIdentifier(node)) {
      let target: ts.Node = node;
      while (target.parent && ts.isParenthesizedExpression(target.parent)) {
        target = target.parent;
      }
      const p = target.parent;
      const isDirectCall = Boolean(p && ts.isCallExpression(p) && p.expression === target);
      const isReactiveConsumer = Boolean(
        p &&
          ts.isCallExpression(p) &&
          p.arguments[0] === target &&
          ts.isIdentifier(p.expression) &&
          SOLID_ACCESSOR_CONSUMERS.has(p.expression.text),
      );
      let isTypedAccessorProp = false;
      if (
        p &&
        ts.isJsxExpression(p) &&
        p.expression === target &&
        ts.isJsxAttribute(p.parent) &&
        ts.isIdentifier(p.parent.name)
      ) {
        const jsxEl = p.parent.parent?.parent;
        if (
          jsxEl &&
          (ts.isJsxOpeningElement(jsxEl) || ts.isJsxSelfClosingElement(jsxEl)) &&
          ts.isIdentifier(jsxEl.tagName)
        ) {
          isTypedAccessorProp = componentPropAcceptsAccessor(
            syntax,
            jsxEl.tagName.text,
            p.parent.name.text,
          );
        }
      }
      if (!isDirectCall && !isReactiveConsumer && !isTypedAccessorProp) {
        found.push(
          `Solid 2 <Errored> fallback receives an ErrorAccessor; call ${errParam}() instead of using ${errParam} without calling it: ${file}:${lineOf(syntax, node)}`,
        );
      }
      return;
    }
    ts.forEachChild(node, (child) => inspectFallback(child, errParam));
  }

  visitAst(syntax, (node) => {
    if (
      ts.isJsxOpeningElement(node) &&
      ts.isIdentifier(node.tagName) &&
      node.tagName.text === "Errored"
    ) {
      for (const attr of node.attributes.properties) {
        if (
          !ts.isJsxAttribute(attr) ||
          !ts.isIdentifier(attr.name) ||
          attr.name.text !== "fallback" ||
          !attr.initializer ||
          !ts.isJsxExpression(attr.initializer) ||
          !attr.initializer.expression
        )
          continue;
        const expr = attr.initializer.expression;
        if (isFunctionLike(expr)) {
          const firstParam = expr.parameters[0]?.name;
          if (firstParam && ts.isIdentifier(firstParam)) {
            inspectFallback(expr.body, firstParam.text);
          }
        }
      }
    }
  });
  return found;
}

const UNBOUNDED_REQUEST_RULES: readonly CleanRegexRule[] = [
  [
    /\brequest\.formData\s*\(/,
    (file) =>
      `unbounded request.formData() forbidden (read bounded body stream before parsing FormData): ${file}`,
  ],
  [
    /\brequest\.json\s*\(/,
    (file) =>
      `unbounded request.json() forbidden (use readBoundedJSON from platform/server/http): ${file}`,
  ],
];

export function findUnboundedFormDataViolations(file: string, source: string): string[] {
  return matchCleanRegexRules(file, source, UNBOUNDED_REQUEST_RULES);
}

export function findUnsafeTokenCompareViolations(file: string, source: string): string[] {
  const clean = stripComments(source);
  if (
    /\bruntimeModelToken\s*\(/.test(clean) &&
    /(?:authorization|x-api-key)[^;\n]*(?:===|!==)/.test(clean)
  ) {
    return [
      `non-constant-time token comparison forbidden (use timingSafeEqual from node:crypto): ${file}`,
    ];
  }
  return [];
}

const ADVISORY_LOCK_32BIT_RULES: readonly CleanRegexRule[] = [
  [
    /\bpg_(?:try_)?advisory_(?:xact_)?(?:lock|unlock)(?:_shared)?\s*\(\s*hashtext\s*\(/,
    (file) =>
      `32-bit hashtext() advisory lock forbidden (use 64-bit hashtextextended(key, 0)): ${file}`,
  ],
];

export function findAdvisoryLock32BitViolations(file: string, source: string): string[] {
  if (file === "packages/db/src/client.ts") return [];
  return matchCleanRegexRules(file, source, ADVISORY_LOCK_32BIT_RULES);
}

export function findLifecycleTimerSprawlViolations(file: string, source: string): string[] {
  if (file !== "apps/kabiro/src/platform/server/lifecycle.ts") return [];
  const clean = stripComments(source);
  const count = clean.match(/\bjobs\.(?:every|lane)\s*\(/g)?.length ?? 0;
  if (count > MAX_LIFECYCLE_TIMERS) {
    return [
      `lifecycle timer sprawl (${count} > ${MAX_LIFECYCLE_TIMERS} timers) in ${file}: register periodic tasks into an existing jobs.lane() instead of adding standalone intervals`,
    ];
  }
  return [];
}

export function findOversizedClassAttributeViolations(
  file: string,
  source: string,
  syntaxInput?: SyntaxInput,
): string[] {
  if (
    !file.endsWith(".tsx") ||
    source.length <= MAX_INLINE_CLASS_CHARS ||
    !source.includes("class")
  )
    return [];
  const syntax = resolveSyntax(file, source, syntaxInput);
  const found: string[] = [];
  visitAst(syntax, (node) => {
    if (
      ts.isJsxAttribute(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === "class" &&
      node.initializer &&
      ts.isStringLiteral(node.initializer) &&
      node.initializer.text.length > MAX_INLINE_CLASS_CHARS
    ) {
      found.push(
        `inline class attribute exceeds ${MAX_INLINE_CLASS_CHARS} chars (${node.initializer.text.length}) in ${file}:${lineOf(syntax, node)} (move descendant selector rules to @layer components CSS)`,
      );
    }
  });
  return found;
}

export function findEmptyCatchViolations(
  file: string,
  source: string,
  syntaxInput?: SyntaxInput,
): string[] {
  if (!source.includes("catch")) return [];
  const syntax = resolveSyntax(file, source, syntaxInput);
  const found: string[] = [];
  visitAst(syntax, (node) => {
    if (ts.isCatchClause(node) && node.block.statements.length === 0) {
      const blockText = source.slice(node.block.getStart(syntax), node.block.getEnd());
      if (!/\/\/|\/\*/.test(blockText)) {
        found.push(
          `empty catch {} block forbidden without rationale comment: ${file}:${lineOf(syntax, node)}`,
        );
      }
    }
  });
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

const BLOB_STORE_FUNCTIONS = new Set(["storeTextBlob", "storeJsonBlob"]);

export function findBlobStoreInTransactionViolations(
  file: string,
  source: string,
  syntaxInput?: SyntaxInput,
): string[] {
  if (!/store(?:Text|Json)Blob/.test(source) || !/\.begin\s*\(/.test(source)) return [];
  const syntax = resolveSyntax(file, source, syntaxInput);
  const found: string[] = [];
  function visit(node: ts.Node, inTransaction: boolean) {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "begin"
    ) {
      visit(node.expression, inTransaction);
      for (const arg of node.arguments) {
        const isCallback = ts.isArrowFunction(arg) || ts.isFunctionExpression(arg);
        visit(arg, inTransaction || isCallback);
      }
      return;
    }
    if (inTransaction && ts.isCallExpression(node)) {
      const callee = calleeName(node);
      if (BLOB_STORE_FUNCTIONS.has(callee)) {
        found.push(
          `${callee}() called inside a database .begin() transaction (upload blobs before opening the transaction to avoid holding PG connections/locks during S3 I/O): ${file}:${lineOf(syntax, node)}`,
        );
      }
    }
    ts.forEachChild(node, (child) => visit(child, inTransaction));
  }
  visit(syntax, false);
  return found;
}

export function findMissingMetaJsonbCheckViolations(
  file: string,
  source: string,
  syntaxInput?: SyntaxInput,
): string[] {
  if (!source.includes('jsonb("meta")') && !source.includes("jsonb('meta')")) return [];
  const syntax = resolveSyntax(file, source, syntaxInput);
  const found: string[] = [];
  visitAst(syntax, (node) => {
    if (!ts.isCallExpression(node)) return;
    const isTableDef =
      (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "table") ||
      (ts.isIdentifier(node.expression) && node.expression.text === "pgTable");
    const [nameArg, columnsArg, extraArg] = node.arguments;
    if (
      !isTableDef ||
      !nameArg ||
      !ts.isStringLiteral(nameArg) ||
      !columnsArg ||
      !ts.isObjectLiteralExpression(columnsArg)
    )
      return;
    const hasMetaJsonb = columnsArg.properties.some(
      (prop) =>
        ts.isPropertyAssignment(prop) &&
        propertyNameText(prop.name) === "meta" &&
        /\bjsonb\s*\(\s*["']meta["']\s*\)/.test(prop.initializer.getText(syntax)),
    );
    if (!hasMetaJsonb) return;
    const extraText = extraArg ? stripComments(extraArg.getText(syntax)) : "";
    const hasObjectCheck =
      /\bcheck\s*\([\s\S]*?jsonb_typeof\s*\(\s*\$\{\s*[a-zA-Z0-9_]+\.meta\s*\}\s*\)\s*=\s*'object'(?:::text)?/i.test(
        extraText,
      );
    if (!hasObjectCheck) {
      found.push(
        `Drizzle table "${nameArg.text}" defines meta: jsonb("meta") without a jsonb_typeof(meta) = 'object' CHECK constraint: ${file}:${lineOf(syntax, node)}`,
      );
    }
  });
  return found;
}

const DUPLICATE_BOUNDED_COMMAND_RULES: readonly CleanRegexRule[] = [
  [
    /\bJSON\.stringify\s*\([^;\n]*\)(?:[^\n]*\n){0,6}[^\n]*\bTextEncoder\(\)\.encode\([^;\n]*\)\.byteLength\b/,
    (file) =>
      `duplicate JSON command byte-size guard forbidden (use parseBoundedCommand from shared/command-error): ${file}`,
  ],
];

export function findDuplicateBoundedCommandViolations(file: string, source: string): string[] {
  if (file === "apps/kabiro/src/shared/command-error.ts") return [];
  return matchCleanRegexRules(file, source, DUPLICATE_BOUNDED_COMMAND_RULES);
}

export function findUnpinnedDockerfileFromViolations(file: string, source: string): string[] {
  const found: string[] = [];
  const stages = new Set<string>(["scratch"]);
  const lines = source.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const raw = (lines[i] ?? "").replace(/#.*$/, "").trim();
    if (!/^FROM\s+/i.test(raw)) continue;
    const tokens = raw.split(/\s+/).slice(1);
    let idx = 0;
    while (idx < tokens.length && tokens[idx]?.startsWith("--")) idx += 1;
    const image = tokens[idx];
    if (!image) continue;
    const asIndex = tokens.findIndex((tok, pos) => pos > idx && tok.toUpperCase() === "AS");
    const alias = asIndex >= 0 ? tokens[asIndex + 1] : undefined;
    if (
      !stages.has(image.toLowerCase()) &&
      !image.includes("$") &&
      !/@sha256:[a-f0-9]{64}$/.test(image)
    ) {
      found.push(
        `Dockerfile FROM image must pin an exact @sha256:<64-hex> digest: ${file}:${i + 1} (${image})`,
      );
    }
    if (alias) stages.add(alias.toLowerCase());
  }
  return found;
}

function unwrapExpression(expr: ts.Expression): ts.Expression {
  let current = expr;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isNonNullExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function collectDirectReturnExpressions(fn: ts.ArrowFunction | ts.FunctionExpression): {
  expressions: ts.Expression[];
  singleExpression: ts.Expression | undefined;
} {
  if (!ts.isBlock(fn.body)) {
    const expr = unwrapExpression(fn.body);
    return { expressions: [expr], singleExpression: expr };
  }
  const expressions: ts.Expression[] = [];
  function walk(node: ts.Node) {
    if (
      ts.isArrowFunction(node) ||
      ts.isFunctionExpression(node) ||
      ts.isFunctionDeclaration(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isGetAccessorDeclaration(node) ||
      ts.isSetAccessorDeclaration(node) ||
      ts.isClassExpression(node) ||
      ts.isClassDeclaration(node)
    ) {
      return;
    }
    if (ts.isReturnStatement(node) && node.expression) {
      expressions.push(unwrapExpression(node.expression));
      return;
    }
    ts.forEachChild(node, walk);
  }
  for (const stmt of fn.body.statements) walk(stmt);
  const firstStmt = fn.body.statements[0];
  const singleExpression =
    fn.body.statements.length === 1 &&
    expressions.length === 1 &&
    firstStmt !== undefined &&
    ts.isReturnStatement(firstStmt)
      ? expressions[0]
      : undefined;
  return { expressions, singleExpression };
}

function isPropsPropertyChain(expr: ts.Expression): boolean {
  if (!ts.isPropertyAccessExpression(expr)) return false;
  let current: ts.Expression = expr;
  while (ts.isPropertyAccessExpression(current)) {
    current = unwrapExpression(current.expression);
  }
  return ts.isIdentifier(current) && current.text === "props";
}

export function findUnmemoizedSolidEffectViolations(
  file: string,
  source: string,
  syntaxInput?: SyntaxInput,
): string[] {
  if (!source.includes("createEffect")) return [];
  const syntax = resolveSyntax(file, source, syntaxInput);
  const found: string[] = [];

  visitAst(syntax, (node) => {
    if (
      !ts.isCallExpression(node) ||
      !ts.isIdentifier(node.expression) ||
      node.expression.text !== "createEffect" ||
      node.arguments.length < 2
    )
      return;
    const [compute, effect] = node.arguments;
    if (!compute || !isFunctionLike(compute)) return;
    const line = lineOf(syntax, node);
    const { expressions, singleExpression } = collectDirectReturnExpressions(compute);
    if (
      expressions.some(
        (expr) => ts.isArrayLiteralExpression(expr) || ts.isObjectLiteralExpression(expr),
      )
    ) {
      found.push(
        `use createChangeEffect from apps/kabiro/src/app/realtime/reads or a memoized createMemo with custom equals instead of inline array/object tuple in createEffect: ${file}:${line}`,
      );
    } else if (singleExpression && isPropsPropertyChain(singleExpression)) {
      const readsPrevious =
        effect !== undefined && isFunctionLike(effect) && effect.parameters.length >= 2;
      if (!readsPrevious) {
        found.push(
          `use createChangeEffect(() => ${singleExpression.getText(syntax)}, ...) from apps/kabiro/src/app/realtime/reads instead of unmemoized props.* property access in createEffect: ${file}:${line}`,
        );
      }
    }
  });

  return found;
}

function hasObjectPropertyNamed(obj: ts.ObjectLiteralExpression, name: string): boolean {
  for (const prop of obj.properties) {
    if (ts.isSpreadAssignment(prop)) return true;
    if (
      (ts.isPropertyAssignment(prop) ||
        ts.isShorthandPropertyAssignment(prop) ||
        ts.isMethodDeclaration(prop) ||
        ts.isGetAccessorDeclaration(prop)) &&
      propertyNameText(prop.name) === name
    ) {
      return true;
    }
  }
  return false;
}

export function findMissingStaleCacheKeyViolations(
  file: string,
  source: string,
  syntaxInput?: SyntaxInput,
): string[] {
  if (!source.includes("createLiveQuery")) return [];
  const syntax = resolveSyntax(file, source, syntaxInput);
  const found: string[] = [];

  visitAst(syntax, (node) => {
    if (!ts.isCallExpression(node) || calleeName(node) !== "createLiveQuery") return;
    const firstArg = node.arguments[0];
    if (!firstArg) return;
    const optionsArg = unwrapExpression(firstArg);
    if (
      ts.isObjectLiteralExpression(optionsArg) &&
      !hasObjectPropertyNamed(optionsArg, "staleCacheKey")
    ) {
      found.push(
        `createLiveQuery() options must specify staleCacheKey (use staleCacheKey: (scope) => ... or explicitly opt out with staleCacheKey: () => undefined): ${file}:${lineOf(syntax, node)}`,
      );
    }
  });

  return found;
}

const OBJECT_KEYED_SHOW_EXACT_CALLS = new Set([
  "draft",
  "entry",
  "item",
  "proposal",
  "detail",
  "view",
  "snapshot",
  "selected",
]);
const OBJECT_KEYED_SHOW_SUFFIX_RE = /[a-z](?:Draft|Entry|Item|Proposal|Detail|Snapshot)$/;
const SCALAR_KEY_SUFFIX_RE =
  /(?:ID|Id|Key|Slug|Name|Kind|Mode|Type|Status|Count|Index|Path|Url|URL)$/;

function isSuspiciousKeyedShowExpression(expr: ts.Expression): boolean {
  const unwrapped = unwrapExpression(expr);
  if (ts.isElementAccessExpression(unwrapped)) return true;
  if (ts.isCallExpression(unwrapped)) {
    const callee = calleeName(unwrapped);
    if (!callee || SCALAR_KEY_SUFFIX_RE.test(callee)) return false;
    return OBJECT_KEYED_SHOW_EXACT_CALLS.has(callee) || OBJECT_KEYED_SHOW_SUFFIX_RE.test(callee);
  }
  return false;
}

export function findObjectKeyedShowViolations(
  file: string,
  source: string,
  syntaxInput?: SyntaxInput,
): string[] {
  if (!file.endsWith(".tsx") || !source.includes("<Show") || !source.includes("keyed")) return [];
  const syntax = resolveSyntax(file, source, syntaxInput);
  const found: string[] = [];

  visitAst(syntax, (node) => {
    if (
      (!ts.isJsxOpeningElement(node) && !ts.isJsxSelfClosingElement(node)) ||
      !ts.isIdentifier(node.tagName) ||
      node.tagName.text !== "Show"
    )
      return;
    let hasKeyed = false;
    let whenExpr: ts.Expression | undefined;
    for (const attr of node.attributes.properties) {
      if (!ts.isJsxAttribute(attr) || !ts.isIdentifier(attr.name)) continue;
      if (attr.name.text === "keyed") {
        if (!attr.initializer) {
          hasKeyed = true;
        } else if (ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
          const val = unwrapExpression(attr.initializer.expression);
          if (val.kind !== ts.SyntaxKind.FalseKeyword) hasKeyed = true;
        }
      } else if (
        attr.name.text === "when" &&
        attr.initializer &&
        ts.isJsxExpression(attr.initializer) &&
        attr.initializer.expression
      ) {
        whenExpr = attr.initializer.expression;
      }
    }
    if (hasKeyed && whenExpr && isSuspiciousKeyedShowExpression(whenExpr)) {
      found.push(
        `avoid object-keyed <Show when={${whenExpr.getText(syntax)}} keyed> (key on a scalar ID/key accessor instead so object reference updates do not remount the subtree): ${file}:${lineOf(syntax, node)}`,
      );
    }
  });

  return found;
}

export function findRawServerCallReadInEffectViolations(
  file: string,
  source: string,
  syntaxInput?: SyntaxInput,
): string[] {
  if (
    !file.endsWith(".tsx") ||
    (!source.includes("createEffect") && !source.includes("createChangeEffect")) ||
    (!source.includes("serverCall") && !source.includes("server-functions/"))
  ) {
    return [];
  }
  const syntax = resolveSyntax(file, source, syntaxInput);
  const { named: importedReads, namespaces: importedReadNamespaces } = collectImportedAliases(
    syntax,
    /(?:^|\/)server-functions\/[^/]+$/,
    (name) => /^(?:get|list)[A-Z]/.test(name),
  );

  function isServerReadRef(expr: ts.Expression): string | null {
    const unwrapped = unwrapExpression(expr);
    if (ts.isIdentifier(unwrapped) && importedReads.has(unwrapped.text)) return unwrapped.text;
    if (
      ts.isPropertyAccessExpression(unwrapped) &&
      ts.isIdentifier(unwrapped.expression) &&
      importedReadNamespaces.has(unwrapped.expression.text) &&
      /^(?:get|list)[A-Z]/.test(unwrapped.name.text)
    ) {
      return `${unwrapped.expression.text}.${unwrapped.name.text}`;
    }
    return null;
  }

  if (importedReads.size > 0 || importedReadNamespaces.size > 0) {
    visitAst(syntax, (node) => {
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer &&
        ts.isCallExpression(node.initializer) &&
        ts.isIdentifier(node.initializer.expression) &&
        node.initializer.expression.text === "useServerFn" &&
        node.initializer.arguments[0] &&
        isServerReadRef(node.initializer.arguments[0])
      ) {
        importedReads.add(node.name.text);
      }
    });
  }

  const found: string[] = [];

  function visit(node: ts.Node, inEffect: boolean) {
    if (ts.isCallExpression(node)) {
      if (
        ts.isIdentifier(node.expression) &&
        (node.expression.text === "createEffect" || node.expression.text === "createChangeEffect")
      ) {
        visit(node.expression, inEffect);
        for (const arg of node.arguments) visit(arg, true);
        return;
      }
      if (ts.isIdentifier(node.expression) && node.expression.text === "createLiveQuery") {
        visit(node.expression, inEffect);
        for (const arg of node.arguments) visit(arg, false);
        return;
      }
      if (inEffect) {
        if (
          ts.isIdentifier(node.expression) &&
          node.expression.text === "serverCall" &&
          node.arguments[0]
        ) {
          const inner = unwrapExpression(node.arguments[0]);
          if (ts.isCallExpression(inner)) {
            const callee = calleeName(inner);
            if (/^(?:get|list)[A-Z]/.test(callee)) {
              found.push(
                `raw serverCall(${callee}(...)) read inside createEffect() forbidden (use createLiveQuery with staleCacheKey from apps/kabiro/src/app/realtime/reads instead): ${file}:${lineOf(syntax, node)}`,
              );
              return;
            }
          }
        }
        const directRead = isServerReadRef(node.expression);
        if (directRead) {
          found.push(
            `direct server-function read ${directRead}(...) inside createEffect() forbidden (use createLiveQuery with staleCacheKey or a route loader/async createMemo instead): ${file}:${lineOf(syntax, node)}`,
          );
          return;
        }
      }
    }
    ts.forEachChild(node, (child) => visit(child, inEffect));
  }

  visit(syntax, false);
  return found;
}

function isConstantOneShotExpression(expr: ts.Expression): boolean {
  const unwrapped = unwrapExpression(expr);
  return (
    (ts.isIdentifier(unwrapped) && unwrapped.text === "undefined") ||
    unwrapped.kind === ts.SyntaxKind.NullKeyword ||
    unwrapped.kind === ts.SyntaxKind.TrueKeyword ||
    unwrapped.kind === ts.SyntaxKind.FalseKeyword ||
    ts.isNumericLiteral(unwrapped) ||
    ts.isStringLiteralLike(unwrapped) ||
    ts.isVoidExpression(unwrapped)
  );
}

export function findOneShotSolidEffectViolations(
  file: string,
  source: string,
  syntaxInput?: SyntaxInput,
): string[] {
  if (!source.includes("createEffect")) return [];
  const syntax = resolveSyntax(file, source, syntaxInput);
  const found: string[] = [];

  visitAst(syntax, (node) => {
    if (
      !ts.isCallExpression(node) ||
      !ts.isIdentifier(node.expression) ||
      node.expression.text !== "createEffect" ||
      node.arguments.length < 2
    )
      return;
    const compute = node.arguments[0];
    if (!compute || !isFunctionLike(compute)) return;
    const isEmptyBlock = ts.isBlock(compute.body) && compute.body.statements.length === 0;
    const { singleExpression } = collectDirectReturnExpressions(compute);
    if (isEmptyBlock || (singleExpression && isConstantOneShotExpression(singleExpression))) {
      const label = singleExpression ? singleExpression.getText(syntax) : "{}";
      found.push(
        `one-shot createEffect(() => ${label}, ...) forbidden (use onSettled(() => { ...; return () => ... }) from solid-js): ${file}:${lineOf(syntax, node)}`,
      );
    }
  });

  return found;
}

const SOLID_1X_JSX_NAMESPACES = new Set(["use", "on", "attr", "bool"]);

export function findSolidLegacyApiViolations(
  file: string,
  source: string,
  syntaxInput?: SyntaxInput,
): string[] {
  if (!file.endsWith(".tsx") || (!source.includes("classList") && !source.includes(":"))) return [];
  const syntax = resolveSyntax(file, source, syntaxInput);
  const found: string[] = [];

  visitAst(syntax, (node) => {
    if (
      (!ts.isJsxOpeningElement(node) && !ts.isJsxSelfClosingElement(node)) ||
      !ts.isIdentifier(node.tagName) ||
      !/^[a-z]/.test(node.tagName.text)
    )
      return;
    for (const attr of node.attributes.properties) {
      if (!ts.isJsxAttribute(attr)) continue;
      if (ts.isIdentifier(attr.name) && attr.name.text === "classList") {
        found.push(
          `Solid 1.x JSX attribute classList= on <${node.tagName.text}> forbidden (use class= instead): ${file}:${lineOf(syntax, attr)}`,
        );
      } else if (
        ts.isJsxNamespacedName(attr.name) &&
        SOLID_1X_JSX_NAMESPACES.has(attr.name.namespace.text)
      ) {
        found.push(
          `Solid 1.x JSX directive ${attr.name.namespace.text}:${attr.name.name.text} on <${node.tagName.text}> forbidden in Solid 2.0: ${file}:${lineOf(syntax, attr)}`,
        );
      }
    }
  });

  return found;
}

const ROUTE_COMPONENT_PROPS = new Set([
  "component",
  "errorComponent",
  "pendingComponent",
  "notFoundComponent",
  "shellComponent",
]);

function exprContainsJsx(node: ts.Node): boolean {
  if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node) || ts.isJsxFragment(node)) {
    return true;
  }
  if (isFunctionBoundary(node) || ts.isClassExpression(node) || ts.isClassDeclaration(node)) {
    return false;
  }
  let hit = false;
  ts.forEachChild(node, (child) => {
    if (!hit && exprContainsJsx(child)) hit = true;
  });
  return hit;
}

function hasDirectJsxReturn(
  fn: ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression,
): boolean {
  if (!fn.body) return false;
  if (!ts.isBlock(fn.body)) return exprContainsJsx(fn.body);
  let hit = false;
  function walk(node: ts.Node) {
    if (hit) return;
    if (isFunctionBoundary(node) || ts.isClassExpression(node) || ts.isClassDeclaration(node)) {
      return;
    }
    if (ts.isReturnStatement(node) && node.expression && exprContainsJsx(node.expression)) {
      hit = true;
      return;
    }
    ts.forEachChild(node, walk);
  }
  for (const stmt of fn.body.statements) walk(stmt);
  return hit;
}

export function findSolidPropsDestructuringViolations(
  file: string,
  source: string,
  syntaxInput?: SyntaxInput,
): string[] {
  if (!file.endsWith(".tsx") || !source.includes("{")) return [];
  const syntax = resolveSyntax(file, source, syntaxInput);
  const found: string[] = [];

  function checkComponent(
    fn: ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression,
    label: string,
  ) {
    const firstParam = fn.parameters[0];
    if (!firstParam || !ts.isObjectBindingPattern(firstParam.name)) return;
    if (!hasDirectJsxReturn(fn)) return;
    found.push(
      `props destructuring in Solid JSX component ${label} forbidden (accept props and read props.* to preserve Solid 2.0 reactivity): ${file}:${lineOf(syntax, firstParam)}`,
    );
  }

  visitAst(syntax, (node) => {
    if (ts.isFunctionDeclaration(node)) {
      const isDefault = ts
        .getModifiers(node)
        ?.some((mod) => mod.kind === ts.SyntaxKind.DefaultKeyword);
      if ((node.name && /^[A-Z]/.test(node.name.text)) || isDefault) {
        checkComponent(node, node.name?.text ?? "default");
      }
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      /^[A-Z]/.test(node.name.text) &&
      node.initializer
    ) {
      const init = unwrapExpression(node.initializer);
      if (isFunctionLike(init)) checkComponent(init, node.name.text);
    } else if (
      ts.isPropertyAssignment(node) &&
      ts.isIdentifier(node.name) &&
      ROUTE_COMPONENT_PROPS.has(node.name.text)
    ) {
      const init = unwrapExpression(node.initializer);
      if (isFunctionLike(init)) checkComponent(init, node.name.text);
    }
  });

  return found;
}

export function findServerFunctionValidatorViolations(
  file: string,
  source: string,
  syntaxInput?: SyntaxInput,
): string[] {
  if (!source.includes("createServerFn")) return [];
  const syntax = resolveSyntax(file, source, syntaxInput);
  const factories = new Set<string>([
    "createServerFn",
    ...collectImportedAliases(syntax, "@tanstack/solid-start", (name) => name === "createServerFn")
      .named,
  ]);

  const found: string[] = [];
  for (const stmt of syntax.statements) {
    if (
      !ts.isVariableStatement(stmt) ||
      !ts.getModifiers(stmt)?.some((mod) => mod.kind === ts.SyntaxKind.ExportKeyword)
    ) {
      continue;
    }
    for (const decl of stmt.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
      let cur: ts.Expression = unwrapExpression(decl.initializer);
      let isServerFn = false;
      let hasValidator = false;
      const validatorArgs: ts.Expression[] = [];
      while (ts.isCallExpression(cur)) {
        if (ts.isIdentifier(cur.expression) && factories.has(cur.expression.text)) {
          isServerFn = true;
          break;
        }
        if (ts.isPropertyAccessExpression(cur.expression)) {
          if (
            cur.expression.name.text === "validator" ||
            cur.expression.name.text === "inputValidator"
          ) {
            hasValidator = true;
            if (cur.arguments[0]) validatorArgs.push(unwrapExpression(cur.arguments[0]));
          }
          cur = unwrapExpression(cur.expression.expression);
        } else {
          break;
        }
      }
      if (!isServerFn) continue;
      const line = lineOf(syntax, decl);
      if (!hasValidator) {
        found.push(
          `exported server function ${decl.name.text} must declare .validator(...) to validate boundary input: ${file}:${line}`,
        );
        continue;
      }
      for (const vArg of validatorArgs) {
        if (
          isFunctionLike(vArg) &&
          vArg.parameters.length === 1 &&
          vArg.parameters[0] &&
          ts.isIdentifier(vArg.parameters[0].name)
        ) {
          const paramName = vArg.parameters[0].name.text;
          const { singleExpression } = collectDirectReturnExpressions(vArg);
          if (
            singleExpression &&
            ts.isIdentifier(singleExpression) &&
            singleExpression.text === paramName
          ) {
            found.push(
              `exported server function ${decl.name.text} must not use a pass-through identity .validator((${paramName}) => ${paramName}) (validate input with Zod): ${file}:${line}`,
            );
          }
        }
      }
    }
  }
  return found;
}

export function findNullRouteComponentViolations(
  file: string,
  source: string,
  syntaxInput?: SyntaxInput,
): string[] {
  if (!file.endsWith(".tsx") || !source.includes("component") || !source.includes("null")) {
    return [];
  }
  const syntax = resolveSyntax(file, source, syntaxInput);
  const found: string[] = [];

  visitAst(syntax, (node) => {
    if (
      ts.isPropertyAssignment(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === "component"
    ) {
      const init = unwrapExpression(node.initializer);
      if (isFunctionLike(init)) {
        const { singleExpression } = collectDirectReturnExpressions(init);
        if (singleExpression?.kind === ts.SyntaxKind.NullKeyword) {
          found.push(
            `stub route component: () => null forbidden (render a real route component or remove the stub route): ${file}:${lineOf(syntax, node)}`,
          );
        }
      }
    } else if (
      ts.isMethodDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === "component" &&
      node.body &&
      node.body.statements.length === 1
    ) {
      const stmt = node.body.statements[0];
      if (
        stmt &&
        ts.isReturnStatement(stmt) &&
        stmt.expression &&
        unwrapExpression(stmt.expression).kind === ts.SyntaxKind.NullKeyword
      ) {
        found.push(
          `stub route component: () => null forbidden (render a real route component or remove the stub route): ${file}:${lineOf(syntax, node)}`,
        );
      }
    }
  });

  return found;
}

function exprContainsServerEndpoint(node: ts.Node): boolean {
  if (
    ts.isStringLiteralLike(node) ||
    ts.isTemplateHead(node) ||
    ts.isTemplateMiddle(node) ||
    ts.isTemplateTail(node)
  ) {
    return node.text.includes("/_server/") || node.text === "/_server";
  }
  if (isFunctionBoundary(node)) return false;
  let hit = false;
  ts.forEachChild(node, (child) => {
    if (!hit && exprContainsServerEndpoint(child)) hit = true;
  });
  return hit;
}

export function findRawServerEndpointFetchViolations(
  file: string,
  source: string,
  syntaxInput?: SyntaxInput,
): string[] {
  if (!source.includes("fetch") || !source.includes("/_server")) return [];
  const syntax = resolveSyntax(file, source, syntaxInput);
  const found: string[] = [];

  visitAst(syntax, (node) => {
    if (
      ts.isCallExpression(node) &&
      isClientNetworkCall(node) === "fetch" &&
      node.arguments[0] &&
      exprContainsServerEndpoint(node.arguments[0])
    ) {
      found.push(
        `raw fetch("/_server/...") forbidden in product code (call exported createServerFn functions or useServerFn instead): ${file}:${lineOf(syntax, node)}`,
      );
    }
  });

  return found;
}

const ASSERTION_NAME_RE = /^(?:expect|assert|check|verify)/i;

function isDirectAssertionNode(node: ts.Node): boolean {
  if (ts.isCallExpression(node)) {
    const expr = node.expression;
    if (ts.isIdentifier(expr) && ASSERTION_NAME_RE.test(expr.text)) return true;
    if (ts.isPropertyAccessExpression(expr)) {
      if (ASSERTION_NAME_RE.test(expr.name.text)) return true;
      if (ts.isIdentifier(expr.expression) && ASSERTION_NAME_RE.test(expr.expression.text))
        return true;
    }
  }
  return (
    ts.isPropertyAccessExpression(node) &&
    (node.name.text === "rejects" || node.name.text === "resolves")
  );
}

function collectParamNames(params: ts.NodeArray<ts.ParameterDeclaration>): Set<string> {
  const names = new Set<string>();
  for (const param of params) collectBindingIdentifiers(param.name, names);
  return names;
}

function collectFunctionParamNames(params: ts.NodeArray<ts.ParameterDeclaration>): Set<string> {
  const names = new Set<string>();
  for (const param of params) {
    if (ts.isIdentifier(param.name) && (!param.type || ts.isFunctionTypeNode(param.type))) {
      names.add(param.name.text);
    }
  }
  return names;
}

function classifyTestCall(node: ts.CallExpression): "test" | "each" | null {
  const expr = node.expression;
  if (ts.isIdentifier(expr) && (expr.text === "test" || expr.text === "it")) return "test";
  if (
    ts.isPropertyAccessExpression(expr) &&
    ts.isIdentifier(expr.expression) &&
    (expr.expression.text === "test" || expr.expression.text === "it") &&
    expr.name.text !== "todo" &&
    expr.name.text !== "skip"
  ) {
    return "test";
  }
  if (ts.isCallExpression(expr) && ts.isPropertyAccessExpression(expr.expression)) {
    const inner = expr.expression;
    if (
      ts.isIdentifier(inner.expression) &&
      (inner.expression.text === "test" || inner.expression.text === "it")
    ) {
      if (inner.name.text === "each") return "each";
      if (inner.name.text === "if" || inner.name.text === "skipIf") return "test";
    }
    if (
      ts.isPropertyAccessExpression(inner.expression) &&
      ts.isIdentifier(inner.expression.expression) &&
      (inner.expression.expression.text === "test" || inner.expression.expression.text === "it") &&
      inner.name.text === "each" &&
      inner.expression.name.text !== "skip"
    ) {
      return "each";
    }
  }
  return null;
}

function computeLocalAssertingFunctions(syntax: ts.SourceFile): Set<string> {
  const localFns = new Map<string, ts.Node[]>();
  function register(name: string, body: ts.Node) {
    const bodies = localFns.get(name) ?? [];
    bodies.push(body);
    localFns.set(name, bodies);
  }
  function scan(node: ts.Node) {
    if (ts.isFunctionDeclaration(node) && node.name && node.body) {
      register(node.name.text, node.body);
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
    ) {
      register(node.name.text, node.initializer.body);
    }
    ts.forEachChild(node, scan);
  }
  scan(syntax);

  const asserting = new Set<string>();
  const refGraph = new Map<string, Set<string>>();
  for (const [name, bodies] of localFns) {
    const refs = new Set<string>();
    let directlyAsserts = false;
    function walk(node: ts.Node) {
      if (isDirectAssertionNode(node)) directlyAsserts = true;
      if (ts.isIdentifier(node) && localFns.has(node.text)) refs.add(node.text);
      ts.forEachChild(node, walk);
    }
    for (const body of bodies) walk(body);
    if (directlyAsserts) asserting.add(name);
    refGraph.set(name, refs);
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (const [name, refs] of refGraph) {
      if (asserting.has(name)) continue;
      for (const ref of refs) {
        if (asserting.has(ref)) {
          asserting.add(name);
          changed = true;
          break;
        }
      }
    }
  }
  return asserting;
}

export function findZeroAssertionTestViolations(
  file: string,
  source: string,
  syntaxInput?: SyntaxInput,
): string[] {
  if (!/\b(?:test|it)\s*(?:\.|\()/.test(source)) return [];
  const syntax = resolveSyntax(file, source, syntaxInput);
  const assertingFns = computeLocalAssertingFunctions(syntax);
  const found: string[] = [];

  function nodeContainsAssertion(root: ts.Node): boolean {
    let hit = false;
    visitAst(root, (node) => {
      if (hit) return false;
      if (isDirectAssertionNode(node)) {
        hit = true;
        return false;
      }
    });
    return hit;
  }

  function collectEachAssertingParamNames(
    eachCall: ts.CallExpression,
    cbParams: ts.NodeArray<ts.ParameterDeclaration>,
  ): Set<string> {
    const tableArg = eachCall.arguments[0];
    if (!tableArg) return new Set();
    const unwrapped = ts.isAsExpression(tableArg) ? tableArg.expression : tableArg;
    if (!ts.isArrayLiteralExpression(unwrapped) || unwrapped.elements.length === 0)
      return new Set();
    const rows = unwrapped.elements;
    // Tuple rows: [arg0, arg1, ...] -> positional parameter names where EVERY row asserts.
    const tupleRows = rows.filter(ts.isArrayLiteralExpression);
    if (tupleRows.length === rows.length) {
      const names = new Set<string>();
      for (let i = 0; i < cbParams.length; i += 1) {
        const param = cbParams[i];
        if (param && ts.isIdentifier(param.name)) {
          const everyRowAsserts = tupleRows.every((row) => {
            const elem = row.elements[i];
            return elem !== undefined && nodeContainsAssertion(elem);
          });
          if (everyRowAsserts) names.add(param.name.text);
        }
      }
      return names;
    }
    // Object rows: [{ run: () => expect(...) }, ...] -> destructured property names where EVERY row asserts.
    const objectRows = rows.filter(ts.isObjectLiteralExpression);
    if (objectRows.length === rows.length) {
      const firstParam = cbParams[0];
      if (!firstParam || !ts.isObjectBindingPattern(firstParam.name)) return new Set();
      const names = new Set<string>();
      for (const el of firstParam.name.elements) {
        if (!ts.isIdentifier(el.name)) continue;
        const propKey = el.propertyName ? propertyNameText(el.propertyName) : el.name.text;
        if (!propKey) continue;
        const everyRowAsserts = objectRows.every((row) => {
          const prop = row.properties.find(
            (p) =>
              (ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p)) &&
              propertyNameText(p.name) === propKey,
          );
          return prop !== undefined && nodeContainsAssertion(prop);
        });
        if (everyRowAsserts) names.add(el.name.text);
      }
      return names;
    }
    return new Set();
  }

  function bodyHasAssertion(
    body: ts.Node,
    ownParams: Set<string>,
    eachAssertingParams: Set<string>,
    enclosingFnParams: Set<string>,
    isEach: boolean,
    isWrapperTitle: boolean,
  ): boolean {
    let ok = false;
    function walk(node: ts.Node) {
      if (ok) return;
      if (isDirectAssertionNode(node)) {
        ok = true;
        return;
      }
      if (ts.isCallExpression(node)) {
        if (ts.isIdentifier(node.expression)) {
          const callee = node.expression.text;
          if (
            assertingFns.has(callee) ||
            enclosingFnParams.has(callee) ||
            (isEach && ownParams.has(callee))
          ) {
            ok = true;
            return;
          }
        }
        for (const arg of node.arguments) {
          if (
            ts.isIdentifier(arg) &&
            (assertingFns.has(arg.text) ||
              (isWrapperTitle && enclosingFnParams.has(arg.text)) ||
              eachAssertingParams.has(arg.text))
          ) {
            ok = true;
            return;
          }
        }
      }
      ts.forEachChild(node, walk);
    }
    walk(body);
    return ok;
  }

  function visit(node: ts.Node, enclosingFnParams: Set<string>) {
    if (ts.isCallExpression(node)) {
      const kind = classifyTestCall(node);
      if (kind) {
        const titleArg = node.arguments[0];
        const cb = node.arguments[1];
        const isWrapperTitle =
          titleArg !== undefined &&
          !ts.isStringLiteralLike(titleArg) &&
          !ts.isTemplateExpression(titleArg);
        if (cb && isFunctionLike(cb)) {
          const ownParams = collectParamNames(cb.parameters);
          const eachAssertingParams =
            kind === "each" && ts.isCallExpression(node.expression)
              ? collectEachAssertingParamNames(node.expression, cb.parameters)
              : new Set<string>();
          if (
            !bodyHasAssertion(
              cb.body,
              ownParams,
              eachAssertingParams,
              enclosingFnParams,
              kind === "each",
              isWrapperTitle,
            )
          ) {
            found.push(`zero-assertion test callback forbidden: ${file}:${lineOf(syntax, node)}`);
          }
        } else if (
          cb &&
          ts.isIdentifier(cb) &&
          !assertingFns.has(cb.text) &&
          !(isWrapperTitle && enclosingFnParams.has(cb.text))
        ) {
          found.push(`zero-assertion test callback forbidden: ${file}:${lineOf(syntax, node)}`);
        }
      }
    }
    let nextEnclosing = enclosingFnParams;
    if (
      ts.isFunctionDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isArrowFunction(node)
    ) {
      const fnParams = collectFunctionParamNames(node.parameters);
      if (fnParams.size > 0) {
        nextEnclosing = new Set([...enclosingFnParams, ...fnParams]);
      }
    }
    ts.forEachChild(node, (child) => visit(child, nextEnclosing));
  }

  visit(syntax, new Set());
  return found;
}

export function findOrphanedGoEnvSkipViolations(
  file: string,
  source: string,
  activeEnvVars: ReadonlySet<string>,
): string[] {
  if (!source.includes("KABIRO_") || (!source.includes("Getenv") && !source.includes("LookupEnv")))
    return [];
  const clean = stripComments(source);
  const flaggedVars = new Set<string>();
  const skipBodyRe = /\bt\.Skip(?:f|Now)?\s*\(|\breturn\b/;

  function recordIfOrphaned(envVar: string | undefined) {
    if (!envVar || flaggedVars.has(envVar) || activeEnvVars.has(envVar)) return;
    // Allow self-driven subprocess re-exec helpers that pass "<VAR>=" in the same test file.
    if (clean.includes(`"${envVar}=`) || clean.includes(`\`${envVar}=`)) return;
    flaggedVars.add(envVar);
  }

  // Form 1: if [v :=] os.Getenv("KABIRO_...") ... { ... t.Skip / return ... }
  for (const match of clean.matchAll(
    /\bif\b[^{;\n]*(?:;[^{;\n]*)?\bos\.(?:Getenv|LookupEnv)\(\s*"(KABIRO_[A-Z0-9_]+)"\s*\)[^{]*\{([^}]*)\}/g,
  )) {
    if (skipBodyRe.test(match[2] ?? "")) recordIfOrphaned(match[1]);
  }

  // Form 2: v := os.Getenv("KABIRO_...") followed shortly by if ... v ... { ... t.Skip / return ... }
  for (const match of clean.matchAll(
    /\b([a-zA-Z_][a-zA-Z0-9_]*)(?:\s*,\s*([a-zA-Z_][a-zA-Z0-9_]*))?\s*:?=\s*os\.(?:Getenv|LookupEnv)\(\s*"(KABIRO_[A-Z0-9_]+)"\s*\)[^\n]*\n(?:[^\n]*\n){0,2}\s*if\b([^{]*)\{([^}]*)\}/g,
  )) {
    const varA = match[1] ?? "";
    const varB = match[2] ?? "";
    const envVar = match[3];
    const cond = match[4] ?? "";
    const body = match[5] ?? "";
    const referencesVar =
      (varA !== "_" && new RegExp(`\\b${varA}\\b`).test(cond)) ||
      (varB !== "" && varB !== "_" && new RegExp(`\\b${varB}\\b`).test(cond));
    if (referencesVar && skipBodyRe.test(body)) recordIfOrphaned(envVar);
  }

  return [...flaggedVars].map(
    (envVar) =>
      `orphaned Go test env-gated skip on ${envVar} (not referenced in .github/workflows/ or scripts/): ${file}`,
  );
}

function isClientNetworkCall(node: ts.CallExpression): string | null {
  const expr = node.expression;
  if (ts.isIdentifier(expr) && (expr.text === "serverCall" || expr.text === "fetch")) {
    return expr.text;
  }
  if (
    ts.isPropertyAccessExpression(expr) &&
    expr.name.text === "fetch" &&
    ts.isIdentifier(expr.expression) &&
    (expr.expression.text === "window" || expr.expression.text === "globalThis")
  ) {
    return "fetch";
  }
  return null;
}

function isFunctionBoundary(
  node: ts.Node,
): node is
  | ts.ArrowFunction
  | ts.FunctionExpression
  | ts.FunctionDeclaration
  | ts.MethodDeclaration {
  return (
    ts.isArrowFunction(node) ||
    ts.isFunctionExpression(node) ||
    ts.isFunctionDeclaration(node) ||
    ts.isMethodDeclaration(node)
  );
}

export function findClientPollingLoopViolations(
  file: string,
  source: string,
  syntaxInput?: SyntaxInput,
): string[] {
  if (!source.includes("while") || (!source.includes("serverCall") && !source.includes("fetch")))
    return [];
  const syntax = resolveSyntax(file, source, syntaxInput);
  const found: string[] = [];

  function inspectLoop(loopNode: ts.WhileStatement | ts.DoStatement) {
    let hasAwait = false;
    let firstNetworkCall: { callee: string; line: number } | null = null;
    visitAst(loopNode.statement, (node) => {
      if (isFunctionBoundary(node)) return false;
      if (ts.isAwaitExpression(node)) hasAwait = true;
      if (ts.isCallExpression(node)) {
        const callee = isClientNetworkCall(node);
        if (callee && !firstNetworkCall) {
          firstNetworkCall = { callee, line: lineOf(syntax, node) };
        }
      }
    });
    if (hasAwait && firstNetworkCall !== null) {
      const hit: { callee: string; line: number } = firstNetworkCall;
      found.push(
        `client while-loop polling via ${hit.callee}() forbidden (use createLiveQuery + SSE from apps/kabiro/src/app/realtime/reads): ${file}:${hit.line}`,
      );
    }
  }

  visitAst(syntax, (node) => {
    if (ts.isWhileStatement(node) || ts.isDoStatement(node)) inspectLoop(node);
  });
  return found;
}

// Narrow allowlist of server transport adapters that intentionally serialize a
// single atomic stop/commit check across runtime frame dispatch.
export const ALLOWED_BEFORE_SEND_DB_TRANSACTION_FILES = new Set([
  "apps/kabiro/src/agents/agent/transport.ts",
]);

function isBeforeSendCallback(node: ts.Node): boolean {
  if (ts.isMethodDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "beforeSend")
    return true;
  if (ts.isFunctionDeclaration(node) && node.name?.text === "beforeSend") return true;
  if (!isFunctionLike(node)) return false;
  const parent = node.parent;
  if (
    (ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent)) &&
    ts.isIdentifier(parent.name) &&
    parent.name.text === "beforeSend"
  ) {
    return true;
  }
  const firstParam = node.parameters[0]?.name;
  if (firstParam && ts.isIdentifier(firstParam) && firstParam.text === "send") {
    let ancestor: ts.Node | undefined = parent;
    while (
      ancestor &&
      (ts.isParenthesizedExpression(ancestor) || ts.isConditionalExpression(ancestor))
    ) {
      ancestor = ancestor.parent;
    }
    if (ancestor && ts.isCallExpression(ancestor)) return true;
  }
  return false;
}

function dbTransactionCallee(node: ts.CallExpression): string | null {
  const expr = node.expression;
  if (ts.isIdentifier(expr) && expr.text === "drizzleTransaction") return "drizzleTransaction";
  if (ts.isPropertyAccessExpression(expr)) {
    if (expr.name.text === "drizzleTransaction") return "drizzleTransaction";
    if (
      expr.name.text === "begin" &&
      ts.isPropertyAccessExpression(expr.expression) &&
      expr.expression.name.text === "client"
    ) {
      return "database.client.begin";
    }
  }
  return null;
}

export function findBeforeSendDbTransactionViolations(
  file: string,
  source: string,
  syntaxInput?: SyntaxInput,
): string[] {
  if (ALLOWED_BEFORE_SEND_DB_TRANSACTION_FILES.has(file)) return [];
  if (
    (!source.includes("beforeSend") && !source.includes("send")) ||
    (!source.includes(".begin(") && !source.includes("drizzleTransaction"))
  ) {
    return [];
  }
  const syntax = resolveSyntax(file, source, syntaxInput);
  const found: string[] = [];

  visitAst(syntax, (node) => {
    if (!isBeforeSendCallback(node)) return;
    visitAst(node, (child) => {
      if (child === node || !ts.isCallExpression(child)) return;
      const callee = dbTransactionCallee(child);
      if (callee) {
        found.push(
          `${callee}() inside beforeSend callback forbidden (do not hold PostgreSQL transactions/locks across runtime frame dispatch): ${file}:${lineOf(syntax, child)}`,
        );
      }
    });
    return false;
  });

  return found;
}

function isKabiroProcessCall(expr: ts.Expression): boolean {
  let current = unwrapExpression(expr);
  while (ts.isAwaitExpression(current)) {
    current = unwrapExpression(current.expression);
  }
  return (
    ts.isCallExpression(current) &&
    ts.isIdentifier(current.expression) &&
    current.expression.text === "kabiroProcess"
  );
}

export function findUnusedProcStartViolations(
  file: string,
  source: string,
  syntaxInput?: SyntaxInput,
): string[] {
  if (!source.includes("kabiroProcess") || !source.includes(".start(")) return [];
  const syntax = resolveSyntax(file, source, syntaxInput);
  const procVars = new Set<string>();
  const startedCalls: Array<{ name: string; line: number }> = [];
  let readsBase = false;

  visitAst(syntax, (node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      isKabiroProcessCall(node.initializer)
    ) {
      procVars.add(node.name.text);
    } else if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(node.left) &&
      isKabiroProcessCall(node.right)
    ) {
      procVars.add(node.left.text);
    } else if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "withOwnedResource"
    ) {
      const [factory, consumer] = node.arguments;
      if (
        factory?.getText(syntax).includes("kabiroProcess") &&
        consumer &&
        isFunctionLike(consumer)
      ) {
        const firstParam = consumer.parameters[0]?.name;
        if (firstParam && ts.isIdentifier(firstParam)) procVars.add(firstParam.text);
      }
    } else if (
      ts.isParameter(node) &&
      ts.isIdentifier(node.name) &&
      node.type?.getText(syntax).includes("kabiroProcess")
    ) {
      procVars.add(node.name.text);
    }
  });
  if (procVars.size === 0) return [];

  visitAst(syntax, (node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "start" &&
      ts.isIdentifier(node.expression.expression) &&
      procVars.has(node.expression.expression.text)
    ) {
      startedCalls.push({ name: node.expression.expression.text, line: lineOf(syntax, node) });
    } else if (ts.isPropertyAccessExpression(node) && node.name.text === "base") {
      readsBase = true;
    } else if (
      ts.isBindingElement(node) &&
      ((node.propertyName &&
        ts.isIdentifier(node.propertyName) &&
        node.propertyName.text === "base") ||
        (!node.propertyName && ts.isIdentifier(node.name) && node.name.text === "base"))
    ) {
      readsBase = true;
    }
  });
  if (readsBase || startedCalls.length === 0) return [];

  return startedCalls.map(
    ({ name, line }) =>
      `unused kabiroProcess ${name}.start() without reading .base (remove HTTP server startup and use ${name}.connect() directly): ${file}:${line}`,
  );
}
