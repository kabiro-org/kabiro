import ts from "typescript";

export const MAX_TS_FILE_LINES = 960;
export const MAX_GO_FILE_LINES = 600;
export const MAX_BROWSER_SPEC_LINES = 500;
const MAX_LIFECYCLE_TIMERS = 6;

export const stripComments = (source: string) =>
  source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:\\])\/\/[^\n]*/g, "$1");

type SyntaxInput = ts.SourceFile | (() => ts.SourceFile);

export const parseTypeScriptSource = (file: string, source: string): ts.SourceFile =>
  ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );

const resolveSyntax = (file: string, source: string, syntax?: SyntaxInput): ts.SourceFile =>
  !syntax ? parseTypeScriptSource(file, source) : typeof syntax === "function" ? syntax() : syntax;

const lineOf = (syntax: ts.SourceFile, node: ts.Node): number =>
  syntax.getLineAndCharacterOfPosition(node.getStart(syntax)).line + 1;

const calleeName = (node: ts.CallExpression): string =>
  ts.isIdentifier(node.expression)
    ? node.expression.text
    : ts.isPropertyAccessExpression(node.expression)
      ? node.expression.name.text
      : "";

const isId = (node: ts.Node | undefined, text?: string): node is ts.Identifier =>
  Boolean(node && ts.isIdentifier(node) && (text === undefined || node.text === text));

const isProp = (node: ts.Node | undefined, name?: string): node is ts.PropertyAccessExpression =>
  Boolean(
    node && ts.isPropertyAccessExpression(node) && (name === undefined || node.name.text === name),
  );

const isCall = (node: ts.Node | undefined, name?: string): node is ts.CallExpression =>
  Boolean(node && ts.isCallExpression(node) && (name === undefined || isId(node.expression, name)));

const isPropCall = (node: ts.Node | undefined, name: string): node is ts.CallExpression =>
  Boolean(node && ts.isCallExpression(node) && isProp(node.expression, name));

const isFunctionLike = (node: ts.Node): node is ts.ArrowFunction | ts.FunctionExpression =>
  ts.isArrowFunction(node) || ts.isFunctionExpression(node);

const isFunctionBoundary = (
  n: ts.Node,
): n is ts.ArrowFunction | ts.FunctionExpression | ts.FunctionDeclaration | ts.MethodDeclaration =>
  isFunctionLike(n) || ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n);

const isScopeBoundary = (n: ts.Node) =>
  isFunctionBoundary(n) ||
  ts.isGetAccessorDeclaration(n) ||
  ts.isSetAccessorDeclaration(n) ||
  ts.isClassExpression(n) ||
  ts.isClassDeclaration(n);
const propertyNameText = (n: ts.PropertyName | undefined) =>
  n && (ts.isIdentifier(n) || ts.isStringLiteral(n)) ? n.text : null;
const isJsxTag = (
  n: ts.Node,
  tag?: string,
): n is (ts.JsxOpeningElement | ts.JsxSelfClosingElement) & { tagName: ts.Identifier } =>
  (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) && isId(n.tagName, tag);
const jsxAttrExpr = (a: ts.JsxAttribute) =>
  a.initializer && ts.isJsxExpression(a.initializer) ? a.initializer.expression : undefined;

function visitAst(root: ts.Node, onNode: (node: ts.Node) => boolean | undefined): void {
  const walk = (n: ts.Node) => {
    if (onNode(n) !== false) ts.forEachChild(n, walk);
  };
  walk(root);
}

type AstCtx = {
  file: string;
  source: string;
  syntax: ts.SourceFile;
  push: (msg: string, node?: ts.Node) => void;
};
type AstCheck = (file: string, source: string, syntaxInput?: SyntaxInput) => string[];

const astRule =
  (guard: (file: string, source: string) => boolean, run: (ctx: AstCtx) => void): AstCheck =>
  (file, source, syntaxInput) => {
    if (!guard(file, source)) return [];
    const syntax = resolveSyntax(file, source, syntaxInput);
    const found: string[] = [];
    run({
      file,
      source,
      syntax,
      push: (m, n) => found.push(n ? `${m}: ${file}:${lineOf(syntax, n)}` : m),
    });
    return found;
  };

const astNodeRule = (
  guard: (file: string, source: string) => boolean,
  onNode: (node: ts.Node, ctx: AstCtx) => boolean | undefined,
): AstCheck => astRule(guard, (ctx) => visitAst(ctx.syntax, (node) => onNode(node, ctx)));

function hasDescendant(
  root: ts.Node,
  predicate: (node: ts.Node) => boolean,
  stop?: (node: ts.Node) => boolean,
): boolean {
  let hit = false;
  visitAst(root, (node) => {
    if (hit || predicate(node)) {
      hit = true;
      return false;
    }
    if (stop?.(node)) return false;
  });
  return hit;
}

function unwrapExpression(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (
    ts.isParenthesizedExpression(cur) ||
    ts.isAsExpression(cur) ||
    ts.isSatisfiesExpression(cur) ||
    ts.isNonNullExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
}

function collectImportedAliases(
  syntax: ts.SourceFile,
  moduleMatcher: string | RegExp,
  nameFilter?: (original: string) => boolean,
) {
  const named = new Set<string>();
  const namespaces = new Set<string>();
  for (const s of syntax.statements) {
    if (
      !ts.isImportDeclaration(s) ||
      !ts.isStringLiteral(s.moduleSpecifier) ||
      s.importClause?.isTypeOnly
    )
      continue;
    const spec = s.moduleSpecifier.text;
    const ok =
      typeof moduleMatcher === "string" ? spec === moduleMatcher : moduleMatcher.test(spec);
    const b = ok ? s.importClause?.namedBindings : undefined;
    if (!b) continue;
    if (ts.isNamespaceImport(b)) namespaces.add(b.name.text);
    else if (ts.isNamedImports(b)) {
      for (const el of b.elements) {
        if (!el.isTypeOnly && (!nameFilter || nameFilter((el.propertyName ?? el.name).text)))
          named.add(el.name.text);
      }
    }
  }
  return { named, namespaces };
}

type CleanRegexRule = readonly [pattern: RegExp, message: string];

const regexRule =
  (rules: readonly CleanRegexRule[], skip?: (file: string) => boolean) =>
  (file: string, source: string): string[] => {
    if (skip?.(file)) return [];
    const clean = stripComments(source);
    return rules.flatMap(([re, msg]) => (re.test(clean) ? [`${msg}: ${file}`] : []));
  };

export const findTestContractViolations = regexRule([
  [
    /\b\w+\.(?:startsWith|includes)\(\s*["'`][^"'`]*(?:"(?:kabiro|auth)"\."|(?:FROM|UPDATE|INSERT INTO|DELETE FROM)\s+"?kabiro"?\.)/i,
    "raw-SQL-string mock DB forbidden in unit test (use real PG integration test)",
  ],
  [
    /(?:prompt|messages|instructions)\s*\.\s*(?:includes|match|startsWith)\s*\(/,
    "prompt-substring mock LLM forbidden in unit test",
  ],
  [
    /readFile(?:Sync)?\([^)]*\.(?:css|tsx)["'`]/,
    "static CSS/TSX source-file grep forbidden in unit test",
  ],
]);

export const hasRawTextInputElement = (s: string) =>
  [...stripComments(s).matchAll(/<input\b[^>]*>/gs)].some(
    (m) => !/type\s*=\s*["'](?:file|checkbox|radio|range|hidden|color)["']/.test(m[0] ?? ""),
  );
export const hasRawSelectElement = (s: string) => /<select\b/.test(stripComments(s));
export const hasRawTextareaElement = (s: string) => /<textarea\b/.test(stripComments(s));
export const hasControlledInputOnInput = (s: string) =>
  [...stripComments(s).matchAll(/<(?:Input|Textarea)\b[\s\S]*?\/>/g)].some(
    ([tag = ""]) => /\bonInput\s*=/.test(tag) && !/\bonValueChange\s*=/.test(tag),
  );

const FRESH_AUTH_SERVER_FUNCTIONS = new Set(
  "saveModelConnection addSSHKey removeSSHKey saveIdentityConfiguration saveProjectMember createAccount createReleaseAccess rotateReleaseAccess".split(
    " ",
  ),
);

function* topLevelDecls(syntax: ts.SourceFile, exportedOnly = false) {
  for (const stmt of syntax.statements) {
    if (
      !ts.isVariableStatement(stmt) ||
      (exportedOnly && !ts.getModifiers(stmt)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword))
    )
      continue;
    for (const d of stmt.declarationList.declarations)
      if (ts.isIdentifier(d.name)) yield d as ts.VariableDeclaration & { name: ts.Identifier };
  }
}

export const findFreshWriteAuthViolations = astRule(
  (_, source) => [...FRESH_AUTH_SERVER_FUNCTIONS].some((name) => source.includes(name)),
  ({ file, syntax, push }) => {
    for (const decl of topLevelDecls(syntax)) {
      if (
        FRESH_AUTH_SERVER_FUNCTIONS.has(decl.name.text) &&
        !/\bfreshWriteMiddleware\b/.test(decl.initializer?.getText(syntax) ?? "")
      ) {
        push(
          `sensitive server function ${decl.name.text} must use freshWriteMiddleware instead of writeMiddleware: ${file}`,
        );
      }
    }
  },
);

export function findBrowserGatewayRootExecViolations(file: string, source: string): string[] {
  const lines = source.split("\n");
  const found: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!/^func\s/.test(lines[i] ?? "")) continue;
    let depth = 0;
    let started = false;
    let end = i;
    for (let j = i; j < lines.length; j++) {
      for (const ch of (lines[j] ?? "").replace(/"(?:\\.|[^"\\])*"|`[^`]*`|\/\/.*$/g, "")) {
        if (ch === "{") [depth, started] = [depth + 1, true];
        else if (ch === "}") depth -= 1;
      }
      if (started && depth <= 0) {
        end = j;
        break;
      }
    }
    const fnBody = lines.slice(i, end + 1).join("\n");
    const execs = fnBody.match(/\bexec\.Command(?:Context)?\s*\(/g)?.length ?? 0;
    const drops =
      fnBody.match(/\b(?:prepareNativeBrowserProcess|prepareDesktopProcess)\s*\(/g)?.length ?? 0;
    if (execs > 0 && drops < execs)
      found.push(
        `browser gateway exec.Command without privilege drop (${drops}/${execs} prepared via prepareNativeBrowserProcess/prepareDesktopProcess): ${file}:${i + 1}`,
      );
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
  )
    found.push(
      `unix.Prctl(PR_SET_NO_NEW_PRIVS) only applies to one OS thread (use syscall.AllThreadsSyscall6): ${file}`,
    );
  for (const m of clean.matchAll(/&syscall\.Credential\s*\{([^}]*)\}/g)) {
    if (!/\bGroups\s*:/.test(m[1] ?? ""))
      found.push(
        `syscall.Credential must explicitly set Groups (e.g. Groups: []uint32{}) to drop root supplementary groups: ${file}`,
      );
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
  if (ts.isUnionTypeNode(typeNode))
    return typeNode.types.some((m) => isAccessorTypeNode(m, syntax));
  return /\b(?:Source)?Accessor\s*</.test(typeNode.getText(syntax));
}

function componentPropAcceptsAccessor(
  syntax: ts.SourceFile,
  componentName: string,
  propName: string,
): boolean {
  const check = (params: ts.NodeArray<ts.ParameterDeclaration>) =>
    Boolean(
      params[0]?.type &&
        ts.isTypeLiteralNode(params[0].type) &&
        params[0].type.members.some(
          (m) =>
            ts.isPropertySignature(m) &&
            propertyNameText(m.name) === propName &&
            isAccessorTypeNode(m.type, syntax),
        ),
    );
  for (const stmt of syntax.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === componentName)
      return check(stmt.parameters);
  }
  for (const decl of topLevelDecls(syntax)) {
    if (decl.name.text === componentName && decl.initializer) {
      const init = unwrapExpression(decl.initializer);
      if (isFunctionLike(init)) return check(init.parameters);
    }
  }
  return false;
}

const isNonReferenceIdentifier = (node: ts.Identifier): boolean => {
  const p = node.parent;
  return Boolean(
    p &&
      (((ts.isPropertyAccessExpression(p) ||
        ts.isPropertyAssignment(p) ||
        ts.isJsxAttribute(p) ||
        ts.isMethodDeclaration(p) ||
        ts.isParameter(p) ||
        ts.isVariableDeclaration(p)) &&
        p.name === node) ||
        (ts.isBindingElement(p) && p.propertyName === node) ||
        (ts.isLabeledStatement(p) && p.label === node)),
  );
};

export const findSolidErroredAccessorViolations = astRule(
  (file, source) => file.endsWith(".tsx") && source.includes("<Errored"),
  ({ syntax, push }) => {
    const inspect = (node: ts.Node, errParam: string) => {
      if (ts.isTypeNode(node)) return;
      if (isFunctionBoundary(node) && collectParamNames(node.parameters).has(errParam)) return;
      if (
        ts.isCatchClause(node) &&
        node.variableDeclaration &&
        collectBindingIdentifiers(node.variableDeclaration.name).has(errParam)
      )
        return;
      if (ts.isBlock(node)) {
        for (const stmt of node.statements) {
          if (
            ts.isVariableStatement(stmt) &&
            stmt.declarationList.declarations.some((d) =>
              collectBindingIdentifiers(d.name).has(errParam),
            )
          ) {
            for (const d of stmt.declarationList.declarations) {
              if (d.initializer) inspect(d.initializer, errParam);
            }
            return;
          }
          inspect(stmt, errParam);
        }
        return;
      }
      if (isId(node, errParam) && !isNonReferenceIdentifier(node)) {
        let t: ts.Node = node;
        while (t.parent && ts.isParenthesizedExpression(t.parent)) t = t.parent;
        const p = t.parent;
        const ok =
          (p && ts.isCallExpression(p) && p.expression === t) ||
          (p &&
            ts.isCallExpression(p) &&
            p.arguments[0] === t &&
            ts.isIdentifier(p.expression) &&
            SOLID_ACCESSOR_CONSUMERS.has(p.expression.text)) ||
          (p &&
            ts.isJsxExpression(p) &&
            p.expression === t &&
            ts.isJsxAttribute(p.parent) &&
            ts.isIdentifier(p.parent.name) &&
            p.parent.parent?.parent &&
            isJsxTag(p.parent.parent.parent) &&
            componentPropAcceptsAccessor(
              syntax,
              p.parent.parent.parent.tagName.text,
              p.parent.name.text,
            ));
        if (!ok) {
          push(
            `Solid 2 <Errored> fallback receives an ErrorAccessor; call ${errParam}() instead of using ${errParam} without calling it`,
            node,
          );
        }
        return;
      }
      ts.forEachChild(node, (c) => inspect(c, errParam));
    };

    visitAst(syntax, (node) => {
      if (!ts.isJsxOpeningElement(node) || !isId(node.tagName, "Errored")) return;
      for (const attr of node.attributes.properties) {
        const expr =
          ts.isJsxAttribute(attr) && isId(attr.name, "fallback") ? jsxAttrExpr(attr) : undefined;
        if (expr && isFunctionLike(expr) && isId(expr.parameters[0]?.name)) {
          inspect(expr.body, expr.parameters[0].name.text);
        }
      }
    });
  },
);

export const findUnboundedFormDataViolations = regexRule([
  [
    /\brequest\.formData\s*\(/,
    "unbounded request.formData() forbidden (read bounded body stream before parsing FormData)",
  ],
  [
    /\brequest\.json\s*\(/,
    "unbounded request.json() forbidden (use readBoundedJSON from platform/server/http)",
  ],
]);

export const findUnsafeTokenCompareViolations = (file: string, source: string): string[] => {
  const clean = stripComments(source);
  return /\bruntimeModelToken\s*\(/.test(clean) &&
    /(?:authorization|x-api-key)[^;\n]*(?:===|!==)/.test(clean)
    ? [
        `non-constant-time token comparison forbidden (use timingSafeEqual from node:crypto): ${file}`,
      ]
    : [];
};

export const findAdvisoryLock32BitViolations = regexRule(
  [
    [
      /\bpg_(?:try_)?advisory_(?:xact_)?(?:lock|unlock)(?:_shared)?\s*\(\s*hashtext\s*\(/,
      "32-bit hashtext() advisory lock forbidden (use 64-bit hashtextextended(key, 0))",
    ],
  ],
  (file) => file === "packages/db/src/client.ts",
);

export const findLifecycleTimerSprawlViolations = (file: string, source: string): string[] => {
  if (file !== "apps/kabiro/src/platform/server/lifecycle.ts") return [];
  const count = stripComments(source).match(/\bjobs\.(?:every|lane)\s*\(/g)?.length ?? 0;
  return count > MAX_LIFECYCLE_TIMERS
    ? [
        `lifecycle timer sprawl (${count} > ${MAX_LIFECYCLE_TIMERS} timers) in ${file}: register periodic tasks into an existing jobs.lane() instead of adding standalone intervals`,
      ]
    : [];
};

export function findSuppressionViolations(file: string, source: string): string[] {
  const found: string[] = [];
  source.split("\n").forEach((line, i) => {
    if (/(?:\/\/|\/\*)\s*@ts-ignore\b/.test(line))
      found.push(
        `@ts-ignore is forbidden (fix types or use justified @ts-expect-error): ${file}:${i + 1}`,
      );
    const bm = /biome-ignore\s+([^*\n]+)/.exec(line);
    if (bm) {
      const body = (bm[1] ?? "").replace(/\*\/.*$/, "").trim();
      const ci = body.indexOf(":");
      if ((ci >= 0 ? body.slice(ci + 1).trim() : "").length < 3)
        found.push(`biome-ignore requires an explicit ": <reason>" explanation: ${file}:${i + 1}`);
    }
  });
  return found;
}

const BLOB_STORE_FUNCTIONS = new Set(["storeTextBlob", "storeJsonBlob"]);

export const findBlobStoreInTransactionViolations = astRule(
  (_, source) => /store(?:Text|Json)Blob/.test(source) && /\.begin\s*\(/.test(source),
  ({ syntax, push }) => {
    const visit = (node: ts.Node, inTx: boolean) => {
      if (isPropCall(node, "begin")) {
        visit(node.expression, inTx);
        for (const arg of node.arguments) visit(arg, inTx || isFunctionLike(arg));
        return;
      }
      if (inTx && ts.isCallExpression(node) && BLOB_STORE_FUNCTIONS.has(calleeName(node))) {
        push(
          `${calleeName(node)}() called inside a database .begin() transaction (upload blobs before opening the transaction to avoid holding PG connections/locks during S3 I/O)`,
          node,
        );
      }
      ts.forEachChild(node, (child) => visit(child, inTx));
    };
    visit(syntax, false);
  },
);

export const findDuplicateBoundedCommandViolations = regexRule(
  [
    [
      /\bJSON\.stringify\s*\([^;\n]*\)(?:[^\n]*\n){0,6}[^\n]*\bTextEncoder\(\)\.encode\([^;\n]*\)\.byteLength\b/,
      "duplicate JSON command byte-size guard forbidden (use parseBoundedCommand from shared/command-error)",
    ],
  ],
  (file) => file === "apps/kabiro/src/shared/command-error.ts",
);

export function findUnpinnedDockerfileFromViolations(file: string, source: string): string[] {
  const found: string[] = [];
  const stages = new Set(["scratch"]);
  source.split(/\r?\n/).forEach((line, i) => {
    const raw = line.replace(/#.*$/, "").trim();
    if (!/^FROM\s+/i.test(raw)) return;
    const tokens = raw.split(/\s+/).slice(1);
    const idx = tokens.findIndex((t) => !t.startsWith("--"));
    const image = idx >= 0 ? tokens[idx] : undefined;
    if (!image) return;
    const asIndex = tokens.findIndex((t, pos) => pos > idx && t.toUpperCase() === "AS");
    if (
      !stages.has(image.toLowerCase()) &&
      !image.includes("$") &&
      !/@sha256:[a-f0-9]{64}$/.test(image)
    )
      found.push(
        `Dockerfile FROM image must pin an exact @sha256:<64-hex> digest: ${file}:${i + 1} (${image})`,
      );
    const stageAlias = asIndex >= 0 ? tokens[asIndex + 1] : undefined;
    if (stageAlias) stages.add(stageAlias.toLowerCase());
  });
  return found;
}

function collectDirectReturnExpressions(fn: ts.ArrowFunction | ts.FunctionExpression) {
  if (!ts.isBlock(fn.body)) {
    const expr = unwrapExpression(fn.body);
    return { expressions: [expr], singleExpression: expr };
  }
  const expressions: ts.Expression[] = [];
  for (const stmt of fn.body.statements) {
    visitAst(stmt, (node) => {
      if (isScopeBoundary(node)) return false;
      if (ts.isReturnStatement(node) && node.expression) {
        expressions.push(unwrapExpression(node.expression));
        return false;
      }
    });
  }
  const first = fn.body.statements[0];
  const singleExpression =
    fn.body.statements.length === 1 &&
    expressions.length === 1 &&
    first &&
    ts.isReturnStatement(first)
      ? expressions[0]
      : undefined;
  return { expressions, singleExpression };
}

function isPropsPropertyChain(expr: ts.Expression): boolean {
  if (!ts.isPropertyAccessExpression(expr)) return false;
  let cur: ts.Expression = expr;
  while (ts.isPropertyAccessExpression(cur)) cur = unwrapExpression(cur.expression);
  return isId(cur, "props");
}

const createEffectRule = (
  inspect: (
    node: ts.CallExpression,
    compute: ts.ArrowFunction | ts.FunctionExpression,
    effect: ts.Expression | undefined,
    ctx: AstCtx,
  ) => void,
) =>
  astNodeRule(
    (_, source) => source.includes("createEffect"),
    (node, ctx) => {
      if (
        !ts.isCallExpression(node) ||
        !isId(node.expression, "createEffect") ||
        node.arguments.length < 2
      )
        return;
      const [compute, effect] = node.arguments;
      if (compute && isFunctionLike(compute)) inspect(node, compute, effect, ctx);
    },
  );

export const findUnmemoizedSolidEffectViolations = createEffectRule(
  (node, compute, effect, { syntax, push }) => {
    const { expressions, singleExpression } = collectDirectReturnExpressions(compute);
    if (
      expressions.some((e) => ts.isArrayLiteralExpression(e) || ts.isObjectLiteralExpression(e))
    ) {
      push(
        "use createChangeEffect from apps/kabiro/src/app/realtime/reads or a memoized createMemo with custom equals instead of inline array/object tuple in createEffect",
        node,
      );
    } else if (
      singleExpression &&
      isPropsPropertyChain(singleExpression) &&
      !(effect && isFunctionLike(effect) && effect.parameters.length >= 2)
    ) {
      push(
        `use createChangeEffect(() => ${singleExpression.getText(syntax)}, ...) from apps/kabiro/src/app/realtime/reads instead of unmemoized props.* property access in createEffect`,
        node,
      );
    }
  },
);

const hasObjectPropertyNamed = (obj: ts.ObjectLiteralExpression, name: string) =>
  obj.properties.some(
    (p) =>
      ts.isSpreadAssignment(p) ||
      (propertyNameText("name" in p ? p.name : undefined) === name &&
        (ts.isPropertyAssignment(p) ||
          ts.isShorthandPropertyAssignment(p) ||
          ts.isMethodDeclaration(p) ||
          ts.isGetAccessorDeclaration(p))),
  );

export const findMissingStaleCacheKeyViolations = astNodeRule(
  (_, source) => source.includes("createLiveQuery"),
  (node, { push }) => {
    if (!ts.isCallExpression(node) || calleeName(node) !== "createLiveQuery" || !node.arguments[0])
      return;
    const opt = unwrapExpression(node.arguments[0]);
    if (ts.isObjectLiteralExpression(opt) && !hasObjectPropertyNamed(opt, "staleCacheKey")) {
      push(
        "createLiveQuery() options must specify staleCacheKey (use staleCacheKey: (scope) => ... or explicitly opt out with staleCacheKey: () => undefined)",
        node,
      );
    }
  },
);

const OBJECT_KEYED_SHOW_EXACT_CALLS = new Set(
  "draft entry item proposal detail view snapshot selected".split(" "),
);
const OBJECT_KEYED_SHOW_SUFFIX_RE = /[a-z](?:Draft|Entry|Item|Proposal|Detail|Snapshot)$/;
const SCALAR_KEY_SUFFIX_RE =
  /(?:ID|Id|Key|Slug|Name|Kind|Mode|Type|Status|Count|Index|Path|Url|URL)$/;

function isSuspiciousKeyedShowExpression(expr: ts.Expression): boolean {
  const u = unwrapExpression(expr);
  if (ts.isElementAccessExpression(u)) return true;
  if (!ts.isCallExpression(u)) return false;
  const callee = calleeName(u);
  return Boolean(
    callee &&
      !SCALAR_KEY_SUFFIX_RE.test(callee) &&
      (OBJECT_KEYED_SHOW_EXACT_CALLS.has(callee) || OBJECT_KEYED_SHOW_SUFFIX_RE.test(callee)),
  );
}

export const findObjectKeyedShowViolations = astNodeRule(
  (file, source) => file.endsWith(".tsx") && source.includes("<Show") && source.includes("keyed"),
  (node, { syntax, push }) => {
    if (!isJsxTag(node, "Show")) return;
    let hasKeyed = false;
    let whenExpr: ts.Expression | undefined;
    for (const a of node.attributes.properties) {
      if (!ts.isJsxAttribute(a) || !ts.isIdentifier(a.name)) continue;
      if (a.name.text === "keyed") {
        const v = jsxAttrExpr(a);
        hasKeyed ||=
          !a.initializer || Boolean(v && unwrapExpression(v).kind !== ts.SyntaxKind.FalseKeyword);
      } else if (a.name.text === "when") whenExpr = jsxAttrExpr(a);
    }
    if (hasKeyed && whenExpr && isSuspiciousKeyedShowExpression(whenExpr))
      push(
        `avoid object-keyed <Show when={${whenExpr.getText(syntax)}} keyed> (key on a scalar ID/key accessor instead so object reference updates do not remount the subtree)`,
        node,
      );
  },
);

export const findRawServerCallReadInEffectViolations = astRule(
  (file, source) =>
    file.endsWith(".tsx") &&
    (source.includes("createEffect") || source.includes("createChangeEffect")) &&
    (source.includes("serverCall") || source.includes("server-functions/")),
  ({ syntax, push }) => {
    const { named: reads, namespaces: ns } = collectImportedAliases(
      syntax,
      /(?:^|\/)server-functions\/[^/]+$/,
      (name) => /^(?:get|list)[A-Z]/.test(name),
    );
    const readRef = (expr: ts.Expression): string | null => {
      const u = unwrapExpression(expr);
      if (ts.isIdentifier(u) && reads.has(u.text)) return u.text;
      if (
        isProp(u) &&
        isId(u.expression) &&
        ns.has(u.expression.text) &&
        /^(?:get|list)[A-Z]/.test(u.name.text)
      )
        return `${u.expression.text}.${u.name.text}`;
      return null;
    };
    if (reads.size || ns.size) {
      visitAst(syntax, (n) => {
        if (
          ts.isVariableDeclaration(n) &&
          isId(n.name) &&
          isCall(n.initializer, "useServerFn") &&
          n.initializer.arguments[0] &&
          readRef(n.initializer.arguments[0])
        )
          reads.add(n.name.text);
      });
    }
    const visit = (node: ts.Node, inEffect: boolean) => {
      if (ts.isCallExpression(node)) {
        const effectEnter =
          isId(node.expression, "createEffect") || isId(node.expression, "createChangeEffect");
        if (effectEnter || isId(node.expression, "createLiveQuery")) {
          visit(node.expression, inEffect);
          for (const arg of node.arguments) visit(arg, effectEnter);
          return;
        }
        if (inEffect) {
          const inner =
            isId(node.expression, "serverCall") && node.arguments[0]
              ? unwrapExpression(node.arguments[0])
              : undefined;
          const callee = inner && ts.isCallExpression(inner) ? calleeName(inner) : "";
          if (/^(?:get|list)[A-Z]/.test(callee)) {
            push(
              `raw serverCall(${callee}(...)) read inside createEffect() forbidden (use createLiveQuery with staleCacheKey from apps/kabiro/src/app/realtime/reads instead)`,
              node,
            );
            return;
          }
          const directRead = readRef(node.expression);
          if (directRead) {
            push(
              `direct server-function read ${directRead}(...) inside createEffect() forbidden (use createLiveQuery with staleCacheKey or a route loader/async createMemo instead)`,
              node,
            );
            return;
          }
        }
      }
      ts.forEachChild(node, (child) => visit(child, inEffect));
    };
    visit(syntax, false);
  },
);

const isConstantOneShotExpression = (expr: ts.Expression): boolean => {
  const u = unwrapExpression(expr);
  return (
    isId(u, "undefined") ||
    u.kind === ts.SyntaxKind.NullKeyword ||
    u.kind === ts.SyntaxKind.TrueKeyword ||
    u.kind === ts.SyntaxKind.FalseKeyword ||
    ts.isNumericLiteral(u) ||
    ts.isStringLiteralLike(u) ||
    ts.isVoidExpression(u)
  );
};

export const findOneShotSolidEffectViolations = createEffectRule(
  (node, compute, _effect, { syntax, push }) => {
    const isEmptyBlock = ts.isBlock(compute.body) && compute.body.statements.length === 0;
    const { singleExpression } = collectDirectReturnExpressions(compute);
    if (isEmptyBlock || (singleExpression && isConstantOneShotExpression(singleExpression))) {
      push(
        `one-shot createEffect(() => ${singleExpression ? singleExpression.getText(syntax) : "{}"}, ...) forbidden (use onSettled(() => { ...; return () => ... }) from solid-js)`,
        node,
      );
    }
  },
);

const SOLID_1X_JSX_NAMESPACES = new Set(["use", "on", "attr", "bool"]);

export const findSolidLegacyApiViolations = astNodeRule(
  (file, source) => file.endsWith(".tsx") && (source.includes("classList") || source.includes(":")),
  (node, { push }) => {
    if (!isJsxTag(node) || !/^[a-z]/.test(node.tagName.text)) return;
    for (const a of node.attributes.properties) {
      if (!ts.isJsxAttribute(a)) continue;
      if (isId(a.name, "classList"))
        push(
          `Solid 1.x JSX attribute classList= on <${node.tagName.text}> forbidden (use class= instead)`,
          a,
        );
      else if (ts.isJsxNamespacedName(a.name) && SOLID_1X_JSX_NAMESPACES.has(a.name.namespace.text))
        push(
          `Solid 1.x JSX directive ${a.name.namespace.text}:${a.name.name.text} on <${node.tagName.text}> forbidden in Solid 2.0`,
          a,
        );
    }
  },
);

const ROUTE_COMPONENT_PROPS = new Set(
  "component errorComponent pendingComponent notFoundComponent shellComponent".split(" "),
);

const isFnOrClass = (n: ts.Node) =>
  isFunctionBoundary(n) || ts.isClassExpression(n) || ts.isClassDeclaration(n);

const exprContainsJsx = (root: ts.Node): boolean =>
  hasDescendant(
    root,
    (n) => ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n) || ts.isJsxFragment(n),
    isFnOrClass,
  );

const hasDirectJsxReturn = (
  fn: ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression,
): boolean =>
  !fn.body
    ? false
    : !ts.isBlock(fn.body)
      ? exprContainsJsx(fn.body)
      : fn.body.statements.some((s) =>
          hasDescendant(
            s,
            (n) =>
              ts.isReturnStatement(n) && Boolean(n.expression && exprContainsJsx(n.expression)),
            isFnOrClass,
          ),
        );

export const findSolidPropsDestructuringViolations = astNodeRule(
  (file, source) => file.endsWith(".tsx") && source.includes("{"),
  (node, { push }) => {
    const check = (
      fn: ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression,
      label: string,
    ) => {
      const p0 = fn.parameters[0];
      if (p0 && ts.isObjectBindingPattern(p0.name) && hasDirectJsxReturn(fn)) {
        push(
          `props destructuring in Solid JSX component ${label} forbidden (accept props and read props.* to preserve Solid 2.0 reactivity)`,
          p0,
        );
      }
    };
    if (ts.isFunctionDeclaration(node)) {
      const isDefault = ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);
      if ((node.name && /^[A-Z]/.test(node.name.text)) || isDefault)
        check(node, node.name?.text ?? "default");
    } else if (
      ((ts.isVariableDeclaration(node) && isId(node.name) && /^[A-Z]/.test(node.name.text)) ||
        (ts.isPropertyAssignment(node) &&
          isId(node.name) &&
          ROUTE_COMPONENT_PROPS.has(node.name.text))) &&
      node.initializer
    ) {
      const init = unwrapExpression(node.initializer);
      if (isFunctionLike(init)) check(init, node.name.text);
    }
  },
);

export const findServerFunctionValidatorViolations = astRule(
  (_, source) => source.includes("createServerFn"),
  ({ syntax, push }) => {
    const factories = new Set<string>([
      "createServerFn",
      ...collectImportedAliases(syntax, "@tanstack/solid-start", (n) => n === "createServerFn")
        .named,
    ]);
    for (const decl of topLevelDecls(syntax, true)) {
      if (!decl.initializer) continue;
      let cur: ts.Expression = unwrapExpression(decl.initializer);
      let isServerFn = false;
      let hasValidator = false;
      const validatorArgs: ts.Expression[] = [];
      while (ts.isCallExpression(cur)) {
        if (isId(cur.expression) && factories.has(cur.expression.text)) {
          isServerFn = true;
          break;
        }
        if (!isProp(cur.expression)) break;
        if (
          cur.expression.name.text === "validator" ||
          cur.expression.name.text === "inputValidator"
        ) {
          hasValidator = true;
          if (cur.arguments[0]) validatorArgs.push(unwrapExpression(cur.arguments[0]));
        }
        cur = unwrapExpression(cur.expression.expression);
      }
      if (!isServerFn) continue;
      if (!hasValidator) {
        push(
          `exported server function ${decl.name.text} must declare .validator(...) to validate boundary input`,
          decl,
        );
        continue;
      }
      for (const vArg of validatorArgs) {
        if (
          isFunctionLike(vArg) &&
          vArg.parameters.length === 1 &&
          isId(vArg.parameters[0]?.name)
        ) {
          const p = vArg.parameters[0].name.text;
          if (isId(collectDirectReturnExpressions(vArg).singleExpression, p)) {
            push(
              `exported server function ${decl.name.text} must not use a pass-through identity .validator((${p}) => ${p}) (validate input with Zod)`,
              decl,
            );
          }
        }
      }
    }
  },
);

const exprContainsServerEndpoint = (root: ts.Node): boolean =>
  hasDescendant(
    root,
    (n) =>
      (ts.isStringLiteralLike(n) ||
        ts.isTemplateHead(n) ||
        ts.isTemplateMiddle(n) ||
        ts.isTemplateTail(n)) &&
      (n.text.includes("/_server/") || n.text === "/_server"),
    isFunctionBoundary,
  );

export const findRawServerEndpointFetchViolations = astNodeRule(
  (_, source) => source.includes("fetch") && source.includes("/_server"),
  (node, { push }) => {
    if (
      ts.isCallExpression(node) &&
      isClientNetworkCall(node) === "fetch" &&
      node.arguments[0] &&
      exprContainsServerEndpoint(node.arguments[0])
    ) {
      push(
        'raw fetch("/_server/...") forbidden in product code (call exported createServerFn functions or useServerFn instead)',
        node,
      );
    }
  },
);

const collectParamNames = (params: ts.NodeArray<ts.ParameterDeclaration>) => {
  const names = new Set<string>();
  for (const p of params) collectBindingIdentifiers(p.name, names);
  return names;
};

const isClientNetworkCall = (node: ts.CallExpression): string | null =>
  isId(node.expression, "serverCall") || isId(node.expression, "fetch")
    ? node.expression.text
    : isProp(node.expression, "fetch") &&
        (isId(node.expression.expression, "window") ||
          isId(node.expression.expression, "globalThis"))
      ? "fetch"
      : null;

export const findClientPollingLoopViolations = astNodeRule(
  (_, s) => s.includes("while") && (s.includes("serverCall") || s.includes("fetch")),
  (node, { push }) => {
    if (!ts.isWhileStatement(node) && !ts.isDoStatement(node)) return;
    let hasAwait = false;
    let firstCall: { callee: string; node: ts.CallExpression } | null = null;
    visitAst(node.statement, (inner) => {
      if (isFunctionBoundary(inner)) return false;
      if (ts.isAwaitExpression(inner)) hasAwait = true;
      if (ts.isCallExpression(inner) && !firstCall) {
        const callee = isClientNetworkCall(inner);
        if (callee) firstCall = { callee, node: inner };
      }
    });
    if (hasAwait && firstCall !== null) {
      const hit: { callee: string; node: ts.CallExpression } = firstCall;
      push(
        `client while-loop polling via ${hit.callee}() forbidden (use createLiveQuery + SSE from apps/kabiro/src/app/realtime/reads)`,
        hit.node,
      );
    }
  },
);

function isKabiroProcessCall(expr: ts.Expression): boolean {
  let cur = unwrapExpression(expr);
  while (ts.isAwaitExpression(cur)) cur = unwrapExpression(cur.expression);
  return isCall(cur, "kabiroProcess");
}

export const findUnusedProcStartViolations = astRule(
  (_, source) => source.includes("kabiroProcess") && source.includes(".start("),
  ({ syntax, push }) => {
    const procVars = new Set<string>();
    const started: Array<{ name: string; node: ts.CallExpression }> = [];
    let readsBase = false;
    visitAst(syntax, (n) => {
      if (
        ts.isVariableDeclaration(n) &&
        isId(n.name) &&
        n.initializer &&
        isKabiroProcessCall(n.initializer)
      )
        procVars.add(n.name.text);
      else if (
        ts.isBinaryExpression(n) &&
        n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        isId(n.left) &&
        isKabiroProcessCall(n.right)
      )
        procVars.add(n.left.text);
      else if (isCall(n, "withOwnedResource")) {
        const [f, c] = n.arguments;
        if (
          f?.getText(syntax).includes("kabiroProcess") &&
          c &&
          isFunctionLike(c) &&
          isId(c.parameters[0]?.name)
        )
          procVars.add(c.parameters[0].name.text);
      } else if (
        ts.isParameter(n) &&
        isId(n.name) &&
        n.type?.getText(syntax).includes("kabiroProcess")
      )
        procVars.add(n.name.text);
    });
    if (!procVars.size) return;
    visitAst(syntax, (n) => {
      if (
        isPropCall(n, "start") &&
        isProp(n.expression) &&
        isId(n.expression.expression) &&
        procVars.has(n.expression.expression.text)
      )
        started.push({ name: n.expression.expression.text, node: n });
      else if (
        isProp(n, "base") ||
        (ts.isBindingElement(n) && isId(n.propertyName ?? n.name, "base"))
      )
        readsBase = true;
    });
    if (!readsBase)
      for (const { name, node } of started)
        push(
          `unused kabiroProcess ${name}.start() without reading .base (remove HTTP server startup and use ${name}.connect() directly)`,
          node,
        );
  },
);
