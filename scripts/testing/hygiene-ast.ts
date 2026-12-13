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
      `unpooled database.coordination() call forbidden in production code (use database.client transactions): ${file}`,
    ];
  }
  return [];
}

export function findNonApiAuthorizeViolations(
  file: string,
  source: string,
  syntaxInput?: SyntaxInput,
): string[] {
  if (!source.includes("authorizeAPI")) return [];
  const syntax = resolveSyntax(file, source, syntaxInput);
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

export function findSolidErroredAccessorViolations(
  file: string,
  source: string,
  syntaxInput?: SyntaxInput,
): string[] {
  if (!file.endsWith(".tsx") || !source.includes("<Errored")) return [];
  const syntax = resolveSyntax(file, source, syntaxInput);
  const found: string[] = [];
  function inspectFallback(node: ts.Node, errParam: string) {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const callee = node.expression.text;
      if (callee === "isChunkLoadError" || callee === "plainErrorFor") {
        const firstArg = node.arguments[0];
        if (firstArg && ts.isIdentifier(firstArg) && firstArg.text === errParam) {
          const line = syntax.getLineAndCharacterOfPosition(node.getStart(syntax)).line + 1;
          found.push(
            `Solid 2 <Errored> fallback receives an ErrorAccessor; call ${errParam}() instead of passing ${errParam} directly to ${callee}(): ${file}:${line}`,
          );
        }
      }
    }
    ts.forEachChild(node, (child) => inspectFallback(child, errParam));
  }
  function visit(node: ts.Node) {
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
        if (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr)) {
          const firstParam = expr.parameters[0]?.name;
          if (firstParam && ts.isIdentifier(firstParam)) {
            inspectFallback(expr.body, firstParam.text);
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(syntax);
  return found;
}

export function findUnboundedFormDataViolations(file: string, source: string): string[] {
  const clean = stripComments(source);
  const found: string[] = [];
  if (/\brequest\.formData\s*\(/.test(clean)) {
    found.push(
      `unbounded request.formData() forbidden (read bounded body stream before parsing FormData): ${file}`,
    );
  }
  if (/\brequest\.json\s*\(/.test(clean)) {
    found.push(
      `unbounded request.json() forbidden (use readBoundedJSON from platform/server/http): ${file}`,
    );
  }
  return found;
}

export function findUnsafeTokenCompareViolations(file: string, source: string): string[] {
  const clean = stripComments(source);
  const found: string[] = [];
  if (
    /\bruntimeModelToken\s*\(/.test(clean) &&
    /(?:authorization|x-api-key)[^;\n]*(?:===|!==)/.test(clean)
  ) {
    found.push(
      `non-constant-time token comparison forbidden (use timingSafeEqual from node:crypto): ${file}`,
    );
  }
  return found;
}

export function findDeprecatedZodV3Violations(file: string, source: string): string[] {
  const clean = stripComments(source);
  const found: string[] = [];
  if (/\bz\.string\s*\(\s*\)\s*\.\s*(?:url|uuid)\s*\(/.test(clean)) {
    found.push(
      `deprecated Zod v3 z.string().url()/uuid() forbidden (use Zod v4 z.url()/z.uuid()): ${file}`,
    );
  }
  if (/\.\s*passthrough\s*\(\s*\)/.test(clean)) {
    found.push(`deprecated Zod v3 .passthrough() forbidden (use Zod v4 .loose()): ${file}`);
  }
  return found;
}

export function findAdvisoryLock32BitViolations(file: string, source: string): string[] {
  if (file === "packages/db/src/client.ts") return [];
  const clean = stripComments(source);
  if (
    /\bpg_(?:try_)?advisory_(?:xact_)?(?:lock|unlock)(?:_shared)?\s*\(\s*hashtext\s*\(/.test(clean)
  ) {
    return [
      `32-bit hashtext() advisory lock forbidden (use 64-bit hashtextextended(key, 0)): ${file}`,
    ];
  }
  return [];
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
  function visit(node: ts.Node) {
    if (
      ts.isJsxAttribute(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === "class" &&
      node.initializer &&
      ts.isStringLiteral(node.initializer) &&
      node.initializer.text.length > MAX_INLINE_CLASS_CHARS
    ) {
      const line = syntax.getLineAndCharacterOfPosition(node.getStart(syntax)).line + 1;
      found.push(
        `inline class attribute exceeds ${MAX_INLINE_CLASS_CHARS} chars (${node.initializer.text.length}) in ${file}:${line} (move descendant selector rules to @layer components CSS)`,
      );
    }
    ts.forEachChild(node, visit);
  }
  visit(syntax);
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

const BLOB_STORE_FUNCTIONS = new Set(["storeTextBlob", "storeJsonBlob", "storeBinaryBlob"]);

export function findBlobStoreInTransactionViolations(
  file: string,
  source: string,
  syntaxInput?: SyntaxInput,
): string[] {
  if (!/store(?:Text|Json|Binary)Blob/.test(source) || !/\.begin\s*\(/.test(source)) return [];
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
      const callee = ts.isIdentifier(node.expression)
        ? node.expression.text
        : ts.isPropertyAccessExpression(node.expression)
          ? node.expression.name.text
          : "";
      if (BLOB_STORE_FUNCTIONS.has(callee)) {
        const line = syntax.getLineAndCharacterOfPosition(node.getStart(syntax)).line + 1;
        found.push(
          `${callee}() called inside a database .begin() transaction (upload blobs before opening the transaction to avoid holding PG connections/locks during S3 I/O): ${file}:${line}`,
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
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node)) {
      const isTableDef =
        (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "table") ||
        (ts.isIdentifier(node.expression) && node.expression.text === "pgTable");
      const [nameArg, columnsArg, extraArg] = node.arguments;
      if (
        isTableDef &&
        nameArg &&
        ts.isStringLiteral(nameArg) &&
        columnsArg &&
        ts.isObjectLiteralExpression(columnsArg)
      ) {
        const hasMetaJsonb = columnsArg.properties.some(
          (prop) =>
            ts.isPropertyAssignment(prop) &&
            ((ts.isIdentifier(prop.name) && prop.name.text === "meta") ||
              (ts.isStringLiteral(prop.name) && prop.name.text === "meta")) &&
            /\bjsonb\s*\(\s*["']meta["']\s*\)/.test(prop.initializer.getText(syntax)),
        );
        if (hasMetaJsonb) {
          const extraText = extraArg ? stripComments(extraArg.getText(syntax)) : "";
          const hasObjectCheck =
            /\bcheck\s*\([\s\S]*?jsonb_typeof\s*\(\s*\$\{\s*[a-zA-Z0-9_]+\.meta\s*\}\s*\)\s*=\s*'object'(?:::text)?/i.test(
              extraText,
            );
          if (!hasObjectCheck) {
            const line = syntax.getLineAndCharacterOfPosition(node.getStart(syntax)).line + 1;
            found.push(
              `Drizzle table "${nameArg.text}" defines meta: jsonb("meta") without a jsonb_typeof(meta) = 'object' CHECK constraint: ${file}:${line}`,
            );
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(syntax);
  return found;
}

export function findDuplicateBoundedCommandViolations(file: string, source: string): string[] {
  if (file === "apps/kabiro/src/shared/command-error.ts") return [];
  const clean = stripComments(source);
  if (
    /\bJSON\.stringify\s*\([^;\n]*\)(?:[^\n]*\n){0,6}[^\n]*\bTextEncoder\(\)\.encode\([^;\n]*\)\.byteLength\b/.test(
      clean,
    )
  ) {
    return [
      `duplicate JSON command byte-size guard forbidden (use parseBoundedCommand from shared/command-error): ${file}`,
    ];
  }
  return [];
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

  function visit(node: ts.Node) {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "createEffect" &&
      node.arguments.length >= 2
    ) {
      const [compute, effect] = node.arguments;
      if (compute && (ts.isArrowFunction(compute) || ts.isFunctionExpression(compute))) {
        const line = syntax.getLineAndCharacterOfPosition(node.getStart(syntax)).line + 1;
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
            effect !== undefined &&
            (ts.isArrowFunction(effect) || ts.isFunctionExpression(effect)) &&
            effect.parameters.length >= 2;
          if (!readsPrevious) {
            const propExpr = singleExpression.getText(syntax);
            found.push(
              `use createChangeEffect(() => ${propExpr}, ...) from apps/kabiro/src/app/realtime/reads instead of unmemoized props.* property access in createEffect: ${file}:${line}`,
            );
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(syntax);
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
      prop.name &&
      ((ts.isIdentifier(prop.name) && prop.name.text === name) ||
        (ts.isStringLiteral(prop.name) && prop.name.text === name))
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

  function visit(node: ts.Node) {
    if (ts.isCallExpression(node)) {
      const isCreateLiveQuery =
        (ts.isIdentifier(node.expression) && node.expression.text === "createLiveQuery") ||
        (ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === "createLiveQuery");
      const firstArg = node.arguments[0];
      if (isCreateLiveQuery && firstArg) {
        const optionsArg = unwrapExpression(firstArg);
        if (
          ts.isObjectLiteralExpression(optionsArg) &&
          !hasObjectPropertyNamed(optionsArg, "staleCacheKey")
        ) {
          const line = syntax.getLineAndCharacterOfPosition(node.getStart(syntax)).line + 1;
          found.push(
            `createLiveQuery() options must specify staleCacheKey (use staleCacheKey: (scope) => ... or explicitly opt out with staleCacheKey: () => undefined): ${file}:${line}`,
          );
        }
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(syntax);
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
    const callee = ts.isIdentifier(unwrapped.expression)
      ? unwrapped.expression.text
      : ts.isPropertyAccessExpression(unwrapped.expression)
        ? unwrapped.expression.name.text
        : "";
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

  function visit(node: ts.Node) {
    if (
      (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
      ts.isIdentifier(node.tagName) &&
      node.tagName.text === "Show"
    ) {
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
        const line = syntax.getLineAndCharacterOfPosition(node.getStart(syntax)).line + 1;
        const text = whenExpr.getText(syntax);
        found.push(
          `avoid object-keyed <Show when={${text}} keyed> (key on a scalar ID/key accessor instead so object reference updates do not remount the subtree): ${file}:${line}`,
        );
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(syntax);
  return found;
}

export function findRawServerCallReadInEffectViolations(
  file: string,
  source: string,
  syntaxInput?: SyntaxInput,
): string[] {
  if (
    !file.endsWith(".tsx") ||
    !source.includes("createEffect") ||
    !source.includes("serverCall")
  ) {
    return [];
  }
  const syntax = resolveSyntax(file, source, syntaxInput);
  const found: string[] = [];

  function visit(node: ts.Node, inEffect: boolean) {
    if (ts.isCallExpression(node)) {
      if (ts.isIdentifier(node.expression) && node.expression.text === "createEffect") {
        visit(node.expression, inEffect);
        for (const arg of node.arguments) visit(arg, true);
        return;
      }
      if (ts.isIdentifier(node.expression) && node.expression.text === "createLiveQuery") {
        visit(node.expression, inEffect);
        for (const arg of node.arguments) visit(arg, false);
        return;
      }
      if (
        inEffect &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "serverCall" &&
        node.arguments[0]
      ) {
        const inner = unwrapExpression(node.arguments[0]);
        if (ts.isCallExpression(inner)) {
          const callee = ts.isIdentifier(inner.expression)
            ? inner.expression.text
            : ts.isPropertyAccessExpression(inner.expression)
              ? inner.expression.name.text
              : "";
          if (/^(?:get|list)[A-Z]/.test(callee)) {
            const line = syntax.getLineAndCharacterOfPosition(node.getStart(syntax)).line + 1;
            found.push(
              `raw serverCall(${callee}(...)) read inside createEffect() forbidden (use createLiveQuery with staleCacheKey from apps/kabiro/src/app/realtime/reads instead): ${file}:${line}`,
            );
          }
        }
      }
    }
    ts.forEachChild(node, (child) => visit(child, inEffect));
  }

  visit(syntax, false);
  return found;
}

type CssBlock =
  | { kind: "layer"; name: string }
  | { kind: "media" }
  | { kind: "other" }
  | { kind: "rule"; selector: string; startLine: number; declarations: string };

function activeCssLayer(stack: readonly CssBlock[]): string | null {
  for (let i = stack.length - 1; i >= 0; i--) {
    const entry = stack[i];
    if (entry?.kind === "layer") return entry.name;
  }
  return null;
}

export function findCssLayerDisplayOverrideViolations(file: string, source: string): string[] {
  if (!source.includes(".workspace-navigation-trigger") && !source.includes(".settings-content")) {
    return [];
  }
  const found: string[] = [];
  const stack: CssBlock[] = [];
  let line = 1;
  let prelude = "";
  let preludeStartLine = 0;

  for (let i = 0; i < source.length; i++) {
    const ch = source[i] ?? "";
    const next = source[i + 1] ?? "";

    if (ch === "/" && next === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") line += 1;
        i += 1;
      }
      i += 1;
      prelude += " ";
      continue;
    }

    if (ch === '"' || ch === "'") {
      const quote = ch;
      if (preludeStartLine === 0) preludeStartLine = line;
      prelude += ch;
      i += 1;
      while (i < source.length) {
        const qch = source[i] ?? "";
        if (qch === "\n") line += 1;
        prelude += qch;
        if (qch === "\\" && i + 1 < source.length) {
          i += 1;
          const esc = source[i] ?? "";
          if (esc === "\n") line += 1;
          prelude += esc;
        } else if (qch === quote) {
          break;
        }
        i += 1;
      }
      continue;
    }

    if (ch === "\n") {
      line += 1;
      prelude += ch;
      continue;
    }

    if (ch === "{") {
      const header = prelude.replace(/\s+/g, " ").trim();
      const startLine = preludeStartLine || line;
      prelude = "";
      preludeStartLine = 0;
      const layerMatch = /^@layer\s+([a-zA-Z0-9_-]+)/i.exec(header);
      if (layerMatch?.[1]) {
        stack.push({ kind: "layer", name: layerMatch[1].toLowerCase() });
      } else if (/^@media\b/i.test(header)) {
        stack.push({ kind: "media" });
      } else if (header.startsWith("@")) {
        stack.push({ kind: "other" });
      } else {
        stack.push({ kind: "rule", selector: header, startLine, declarations: "" });
      }
      continue;
    }

    if (ch === ";") {
      const top = stack[stack.length - 1];
      if (top?.kind === "rule") top.declarations += `${prelude};`;
      prelude = "";
      preludeStartLine = 0;
      continue;
    }

    if (ch === "}") {
      const top = stack[stack.length - 1];
      if (top?.kind === "rule" && prelude.trim().length > 0) {
        top.declarations += `${prelude};`;
      }
      prelude = "";
      preludeStartLine = 0;
      const popped = stack.pop();
      if (popped?.kind === "rule" && /(?:^|;)\s*display\s*:/i.test(popped.declarations)) {
        const layer = activeCssLayer(stack);
        const inMedia = stack.some((b) => b.kind === "media");
        const layerLabel = layer ? `@layer ${layer}` : "unlayered CSS";
        if (/\.workspace-navigation-trigger\b/.test(popped.selector) && layer !== "utilities") {
          found.push(
            `responsive display override for .workspace-navigation-trigger must live inside @layer utilities (found in ${layerLabel}) so Tailwind's hidden utility does not beat it: ${file}:${popped.startLine}`,
          );
        } else if (
          inMedia &&
          /\.settings-content\b/.test(popped.selector) &&
          layer !== "utilities"
        ) {
          found.push(
            `media-query display override inside .settings-content must live inside @layer utilities (found in ${layerLabel}) so Tailwind's hidden utility does not beat it: ${file}:${popped.startLine}`,
          );
        }
      }
      continue;
    }

    if (preludeStartLine === 0 && !/\s/.test(ch)) preludeStartLine = line;
    prelude += ch;
  }

  return found;
}
