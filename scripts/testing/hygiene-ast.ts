import ts from "typescript";

export const MAX_SIGNAL_PROP_BAG = 15;
export const MAX_TS_FILE_LINES = 900;
export const MAX_GO_FILE_LINES = 600;
export const MAX_BROWSER_SPEC_LINES = 500;
export const MAX_INLINE_CLASS_CHARS = 1400;
export const MAX_LIFECYCLE_TIMERS = 6;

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
  "deleteProjectDeployTarget",
  "approveAndApplyDeployPromotion",
  "rotateProjectInput",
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

export function findSolidErroredAccessorViolations(file: string, source: string): string[] {
  if (!file.endsWith(".tsx") || !source.includes("<Errored")) return [];
  const syntax = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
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

export function findOversizedClassAttributeViolations(file: string, source: string): string[] {
  if (!file.endsWith(".tsx")) return [];
  const syntax = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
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

export function findZeroProjectionEnumDriftViolations(file: string, source: string): string[] {
  if (file !== "packages/zero-schema/src/projection.ts") return [];
  const clean = stripComments(source);
  const found: string[] = [];
  // PostgreSQL-backed enum columns in Zero projection must derive from Drizzle's
  // enumValues or $inferSelect instead of hand-writing string literal unions.
  const requiredDerivations = ["ticketState.enumValues", "knowledgePageState.enumValues"];
  for (const required of requiredDerivations) {
    if (!clean.includes(required)) {
      found.push(
        `Zero projection must derive DB enum from Drizzle schema (${required}) instead of hand-written literals: ${file}`,
      );
    }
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

const BLOB_STORE_FUNCTIONS = new Set(["storeTextBlob", "storeJsonBlob", "storeBinaryBlob"]);

export function findBlobStoreInTransactionViolations(file: string, source: string): string[] {
  if (!/store(?:Text|Json|Binary)Blob/.test(source) || !/\.begin\s*\(/.test(source)) return [];
  const syntax = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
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

export function findMissingMetaJsonbCheckViolations(file: string, source: string): string[] {
  if (!source.includes('jsonb("meta")') && !source.includes("jsonb('meta')")) return [];
  const syntax = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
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
