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
  function bind(name: ts.BindingName) {
    if (ts.isIdentifier(name)) names.add(name.text);
    else if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
      for (const el of name.elements) {
        if (ts.isBindingElement(el)) bind(el.name);
      }
    }
  }
  for (const param of params) bind(param.name);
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

  function bodyHasAssertion(
    body: ts.Node,
    ownParams: Set<string>,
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
            (assertingFns.has(arg.text) || (isWrapperTitle && enclosingFnParams.has(arg.text)))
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
        if (cb && (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb))) {
          const ownParams = collectParamNames(cb.parameters);
          if (
            !bodyHasAssertion(
              cb.body,
              ownParams,
              enclosingFnParams,
              kind === "each",
              isWrapperTitle,
            )
          ) {
            const line = syntax.getLineAndCharacterOfPosition(node.getStart(syntax)).line + 1;
            found.push(`zero-assertion test callback forbidden: ${file}:${line}`);
          }
        } else if (
          cb &&
          ts.isIdentifier(cb) &&
          !assertingFns.has(cb.text) &&
          !(isWrapperTitle && enclosingFnParams.has(cb.text))
        ) {
          const line = syntax.getLineAndCharacterOfPosition(node.getStart(syntax)).line + 1;
          found.push(`zero-assertion test callback forbidden: ${file}:${line}`);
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

function isFunctionBoundary(node: ts.Node): boolean {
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
    function walk(node: ts.Node) {
      if (isFunctionBoundary(node)) return;
      if (ts.isAwaitExpression(node)) hasAwait = true;
      if (ts.isCallExpression(node)) {
        const callee = isClientNetworkCall(node);
        if (callee && !firstNetworkCall) {
          firstNetworkCall = {
            callee,
            line: syntax.getLineAndCharacterOfPosition(node.getStart(syntax)).line + 1,
          };
        }
      }
      ts.forEachChild(node, walk);
    }
    walk(loopNode.statement);
    if (hasAwait && firstNetworkCall !== null) {
      const hit: { callee: string; line: number } = firstNetworkCall;
      found.push(
        `client while-loop polling via ${hit.callee}() forbidden (use createLiveQuery + SSE from apps/kabiro/src/app/realtime/reads): ${file}:${hit.line}`,
      );
    }
  }

  function visit(node: ts.Node) {
    if (ts.isWhileStatement(node) || ts.isDoStatement(node)) {
      inspectLoop(node);
    }
    ts.forEachChild(node, visit);
  }

  visit(syntax);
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
  if (!ts.isArrowFunction(node) && !ts.isFunctionExpression(node)) return false;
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

  function inspectCallback(node: ts.Node) {
    function walk(child: ts.Node) {
      if (ts.isCallExpression(child)) {
        const callee = dbTransactionCallee(child);
        if (callee) {
          const line = syntax.getLineAndCharacterOfPosition(child.getStart(syntax)).line + 1;
          found.push(
            `${callee}() inside beforeSend callback forbidden (do not hold PostgreSQL transactions/locks across runtime frame dispatch): ${file}:${line}`,
          );
        }
      }
      ts.forEachChild(child, walk);
    }
    ts.forEachChild(node, walk);
  }

  function visit(node: ts.Node) {
    if (isBeforeSendCallback(node)) {
      inspectCallback(node);
      return;
    }
    ts.forEachChild(node, visit);
  }

  visit(syntax);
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

  function collectProcVars(node: ts.Node) {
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
        (ts.isArrowFunction(consumer) || ts.isFunctionExpression(consumer))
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
    ts.forEachChild(node, collectProcVars);
  }

  function inspectUsage(node: ts.Node) {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "start" &&
      ts.isIdentifier(node.expression.expression) &&
      procVars.has(node.expression.expression.text)
    ) {
      startedCalls.push({
        name: node.expression.expression.text,
        line: syntax.getLineAndCharacterOfPosition(node.getStart(syntax)).line + 1,
      });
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
    ts.forEachChild(node, inspectUsage);
  }

  collectProcVars(syntax);
  if (procVars.size === 0) return [];
  inspectUsage(syntax);
  if (readsBase || startedCalls.length === 0) return [];

  return startedCalls.map(
    ({ name, line }) =>
      `unused kabiroProcess ${name}.start() without reading .base (remove HTTP server startup and use ${name}.connect() directly): ${file}:${line}`,
  );
}
