import ts from "typescript";

export const MAX_TS_FILE_LINES = 960;
export const MAX_GO_FILE_LINES = 600;
export const MAX_BROWSER_SPEC_LINES = 500;
const MAX_LIFECYCLE_TIMERS = 6;

export const stripComments = (source: string) =>
  source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:\\])\/\/[^\n]*/g, "$1");

type SyntaxInput = ts.SourceFile | (() => ts.SourceFile);
type AstCtx = {
  file: string;
  source: string;
  syntax: ts.SourceFile;
  push: (m: string, n?: ts.Node) => void;
};
type AstCheck = (file: string, source: string, syntaxInput?: SyntaxInput) => string[];

export const parseTypeScriptSource = (file: string, source: string): ts.SourceFile =>
  ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );

const lineOf = (s: ts.SourceFile, n: ts.Node) =>
  s.getLineAndCharacterOfPosition(n.getStart(s)).line + 1;
const isId = (n: ts.Node | undefined, text?: string): n is ts.Identifier =>
  Boolean(n && ts.isIdentifier(n) && (text === undefined || n.text === text));
const isProp = (n: ts.Node | undefined, name?: string): n is ts.PropertyAccessExpression =>
  Boolean(n && ts.isPropertyAccessExpression(n) && (name === undefined || n.name.text === name));
const isCall = (n: ts.Node | undefined, name?: string): n is ts.CallExpression =>
  Boolean(n && ts.isCallExpression(n) && (name === undefined || isId(n.expression, name)));
const isPropCall = (n: ts.Node | undefined, name: string): n is ts.CallExpression =>
  Boolean(n && ts.isCallExpression(n) && isProp(n.expression, name));
const calleeName = (n: ts.CallExpression) =>
  ts.isIdentifier(n.expression)
    ? n.expression.text
    : ts.isPropertyAccessExpression(n.expression)
      ? n.expression.name.text
      : "";
const isFn = (n: ts.Node): n is ts.ArrowFunction | ts.FunctionExpression =>
  ts.isArrowFunction(n) || ts.isFunctionExpression(n);
const isFnBoundary = (
  n: ts.Node,
): n is ts.ArrowFunction | ts.FunctionExpression | ts.FunctionDeclaration | ts.MethodDeclaration =>
  isFn(n) || ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n);
const isClassOrFn = (n: ts.Node) =>
  isFnBoundary(n) || ts.isClassExpression(n) || ts.isClassDeclaration(n);
const isScopeBoundary = (n: ts.Node) =>
  isClassOrFn(n) || ts.isGetAccessorDeclaration(n) || ts.isSetAccessorDeclaration(n);
const propName = (n: ts.PropertyName | undefined) =>
  n && (ts.isIdentifier(n) || ts.isStringLiteral(n)) ? n.text : null;
const hasMod = (n: ts.HasModifiers, k: ts.SyntaxKind) =>
  Boolean(ts.getModifiers(n)?.some((m) => m.kind === k));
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

const astRule =
  (guard: (file: string, source: string) => boolean, run: (ctx: AstCtx) => void): AstCheck =>
  (file, source, syntaxInput) => {
    if (!guard(file, source)) return [];
    const syntax = !syntaxInput
      ? parseTypeScriptSource(file, source)
      : typeof syntaxInput === "function"
        ? syntaxInput()
        : syntaxInput;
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
  guard: (f: string, s: string) => boolean,
  onNode: (n: ts.Node, ctx: AstCtx) => boolean | undefined,
): AstCheck => astRule(guard, (ctx) => visitAst(ctx.syntax, (n) => onNode(n, ctx)));

function hasDescendant(
  root: ts.Node,
  pred: (n: ts.Node) => boolean,
  stop?: (n: ts.Node) => boolean,
) {
  let hit = false;
  visitAst(root, (n) => {
    if (hit || pred(n)) {
      hit = true;
      return false;
    }
    if (stop?.(n)) return false;
  });
  return hit;
}

function unwrap(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (
    ts.isParenthesizedExpression(cur) ||
    ts.isAsExpression(cur) ||
    ts.isSatisfiesExpression(cur) ||
    ts.isNonNullExpression(cur)
  )
    cur = cur.expression;
  return cur;
}

function collectImports(
  syntax: ts.SourceFile,
  mod: string | RegExp,
  filter?: (orig: string) => boolean,
) {
  const [named, namespaces] = [new Set<string>(), new Set<string>()];
  for (const s of syntax.statements) {
    if (
      !ts.isImportDeclaration(s) ||
      !ts.isStringLiteral(s.moduleSpecifier) ||
      s.importClause?.isTypeOnly
    )
      continue;
    const spec = s.moduleSpecifier.text;
    const b = (typeof mod === "string" ? spec === mod : mod.test(spec))
      ? s.importClause?.namedBindings
      : undefined;
    if (!b) continue;
    if (ts.isNamespaceImport(b)) namespaces.add(b.name.text);
    else if (ts.isNamedImports(b))
      for (const el of b.elements)
        if (!el.isTypeOnly && (!filter || filter((el.propertyName ?? el.name).text)))
          named.add(el.name.text);
  }
  return { named, namespaces };
}

function* topLevelDecls(syntax: ts.SourceFile, exportedOnly = false) {
  for (const s of syntax.statements) {
    if (!ts.isVariableStatement(s) || (exportedOnly && !hasMod(s, ts.SyntaxKind.ExportKeyword)))
      continue;
    for (const d of s.declarationList.declarations)
      if (ts.isIdentifier(d.name)) yield d as ts.VariableDeclaration & { name: ts.Identifier };
  }
}

const regexRule =
  (rules: readonly (readonly [RegExp, string])[], skip?: (file: string) => boolean) =>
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
    ([t = ""]) => /\bonInput\s*=/.test(t) && !/\bonValueChange\s*=/.test(t),
  );

const FRESH_AUTH_FNS = new Set(
  "saveModelConnection addSSHKey removeSSHKey saveIdentityConfiguration saveProjectMember createAccount createReleaseAccess rotateReleaseAccess".split(
    " ",
  ),
);

export const findFreshWriteAuthViolations = astRule(
  (_, s) => [...FRESH_AUTH_FNS].some((n) => s.includes(n)),
  ({ file, syntax, push }) => {
    for (const d of topLevelDecls(syntax))
      if (
        FRESH_AUTH_FNS.has(d.name.text) &&
        !/\bfreshWriteMiddleware\b/.test(d.initializer?.getText(syntax) ?? "")
      )
        push(
          `sensitive server function ${d.name.text} must use freshWriteMiddleware instead of writeMiddleware: ${file}`,
        );
  },
);

export function findBrowserGatewayRootExecViolations(file: string, source: string): string[] {
  const lines = source.split("\n");
  const found: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!/^func\s/.test(lines[i] ?? "")) continue;
    let [depth, started, end] = [0, false, i];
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
    const body = lines.slice(i, end + 1).join("\n");
    const execs = body.match(/\bexec\.Command(?:Context)?\s*\(/g)?.length ?? 0;
    const drops =
      body.match(/\b(?:prepareNativeBrowserProcess|prepareDesktopProcess)\s*\(/g)?.length ?? 0;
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
  for (const m of clean.matchAll(/&syscall\.Credential\s*\{([^}]*)\}/g))
    if (!/\bGroups\s*:/.test(m[1] ?? ""))
      found.push(
        `syscall.Credential must explicitly set Groups (e.g. Groups: []uint32{}) to drop root supplementary groups: ${file}`,
      );
  return found;
}

const ACCESSOR_CONSUMERS = new Set(["createEffect", "createChangeEffect", "createMemo"]);

function collectBindings(name: ts.BindingName, out = new Set<string>()): Set<string> {
  if (ts.isIdentifier(name)) out.add(name.text);
  else for (const el of name.elements) if (ts.isBindingElement(el)) collectBindings(el.name, out);
  return out;
}

function isAccessorType(t: ts.TypeNode | undefined, s: ts.SourceFile): boolean {
  if (!t) return false;
  if (ts.isFunctionTypeNode(t)) return t.parameters.length === 0;
  if (ts.isParenthesizedTypeNode(t)) return isAccessorType(t.type, s);
  if (ts.isUnionTypeNode(t)) return t.types.some((m) => isAccessorType(m, s));
  return /\b(?:Source)?Accessor\s*</.test(t.getText(s));
}

function propAcceptsAccessor(syntax: ts.SourceFile, comp: string, prop: string): boolean {
  const has = (params: ts.NodeArray<ts.ParameterDeclaration>) =>
    Boolean(
      params[0]?.type &&
        ts.isTypeLiteralNode(params[0].type) &&
        params[0].type.members.some(
          (m) =>
            ts.isPropertySignature(m) &&
            propName(m.name) === prop &&
            isAccessorType(m.type, syntax),
        ),
    );
  for (const s of syntax.statements)
    if (ts.isFunctionDeclaration(s) && s.name?.text === comp) return has(s.parameters);
  for (const d of topLevelDecls(syntax))
    if (d.name.text === comp && d.initializer) {
      const init = unwrap(d.initializer);
      if (isFn(init)) return has(init.parameters);
    }
  return false;
}

const isNonRefId = (n: ts.Identifier) => {
  const p = n.parent;
  const namedParent =
    p &&
    (ts.isPropertyAccessExpression(p) ||
      ts.isPropertyAssignment(p) ||
      ts.isJsxAttribute(p) ||
      ts.isMethodDeclaration(p) ||
      ts.isParameter(p) ||
      ts.isVariableDeclaration(p));
  return Boolean(
    (namedParent && p.name === n) ||
      (p && ts.isBindingElement(p) && p.propertyName === n) ||
      (p && ts.isLabeledStatement(p) && p.label === n),
  );
};

function isAllowedErroredUse(node: ts.Identifier, syntax: ts.SourceFile): boolean {
  let t: ts.Node = node;
  while (t.parent && ts.isParenthesizedExpression(t.parent)) t = t.parent;
  const p = t.parent;
  if (p && ts.isCallExpression(p)) {
    if (p.expression === t) return true;
    if (
      p.arguments[0] === t &&
      ts.isIdentifier(p.expression) &&
      ACCESSOR_CONSUMERS.has(p.expression.text)
    )
      return true;
  }
  return Boolean(
    p &&
      ts.isJsxExpression(p) &&
      p.expression === t &&
      ts.isJsxAttribute(p.parent) &&
      ts.isIdentifier(p.parent.name) &&
      p.parent.parent?.parent &&
      isJsxTag(p.parent.parent.parent) &&
      propAcceptsAccessor(syntax, p.parent.parent.parent.tagName.text, p.parent.name.text),
  );
}

export const findSolidErroredAccessorViolations = astRule(
  (f, s) => f.endsWith(".tsx") && s.includes("<Errored"),
  ({ syntax, push }) => {
    const inspect = (node: ts.Node, errParam: string) => {
      if (ts.isTypeNode(node)) return;
      if (isFnBoundary(node) && node.parameters.some((p) => collectBindings(p.name).has(errParam)))
        return;
      if (
        ts.isCatchClause(node) &&
        node.variableDeclaration &&
        collectBindings(node.variableDeclaration.name).has(errParam)
      )
        return;
      if (ts.isBlock(node)) {
        for (const stmt of node.statements) {
          if (
            ts.isVariableStatement(stmt) &&
            stmt.declarationList.declarations.some((d) => collectBindings(d.name).has(errParam))
          ) {
            for (const d of stmt.declarationList.declarations)
              if (d.initializer) inspect(d.initializer, errParam);
            return;
          }
          inspect(stmt, errParam);
        }
        return;
      }
      if (isId(node, errParam) && !isNonRefId(node)) {
        if (!isAllowedErroredUse(node, syntax))
          push(
            `Solid 2 <Errored> fallback receives an ErrorAccessor; call ${errParam}() instead of using ${errParam} without calling it`,
            node,
          );
        return;
      }
      ts.forEachChild(node, (c) => inspect(c, errParam));
    };
    visitAst(syntax, (n) => {
      if (!ts.isJsxOpeningElement(n) || !isId(n.tagName, "Errored")) return;
      for (const a of n.attributes.properties) {
        const e = ts.isJsxAttribute(a) && isId(a.name, "fallback") ? jsxAttrExpr(a) : undefined;
        if (e && isFn(e) && isId(e.parameters[0]?.name)) inspect(e.body, e.parameters[0].name.text);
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
  (f) => f === "packages/db/src/client.ts",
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

const STAGE2_RE = /(?:\/\/|\/\*|^\s*\*)\s*[^\n]*\b(?:stage[\s-]?2|stage2-remove)\b/i;
const COMPAT_RE =
  /(?:\/\/|\/\*|^\s*\*)\s*[^\n]*(?:\bno-?op\s+compatibility\b|\bcompatibility\s+(?:shim|no-?ops?|export)\b)/i;
const EXPORTED_NOOP_RE =
  /^\s*export\s+(?:(?:async\s+)?function\s+(\w+)\s*\([^)]*\)(?:\s*:\s*[^{]+)?\s*\{\s*\}|const\s+(\w+)\s*=\s*(?:async\s*)?\([^)]*\)(?:\s*:\s*[^=]+)?\s*=>\s*\{\s*\})/gm;

export function findStage2CompatibilityShimViolations(file: string, source: string): string[] {
  const found: string[] = [];
  source.split("\n").forEach((line, i) => {
    if (STAGE2_RE.test(line))
      found.push(
        `Stage-2 deferral comment forbidden (complete cleanup inline instead of deferring): ${file}:${i + 1}`,
      );
    else if (COMPAT_RE.test(line))
      found.push(
        `compatibility shim comment forbidden (remove dead callers instead of keeping shims): ${file}:${i + 1}`,
      );
  });
  for (const m of stripComments(source).matchAll(EXPORTED_NOOP_RE))
    found.push(
      `exported no-op compatibility shim ${m[1] ?? m[2] ?? "anonymous"}() forbidden (delete dead export and update callers): ${file}`,
    );
  return found;
}

export const findDeadGovernanceArtifactViolations = regexRule(
  [
    "codingModelRequestEpoch",
    "cleanupIntendedAt",
    "browser_session_cleanup_intended_idx",
    "learning_proposal_decision_id_idx",
  ].map(
    (name) =>
      [
        new RegExp(`\\b${name}\\b`),
        `deleted fake-governance/dead artifact "${name}" is forbidden`,
      ] as const,
  ),
);

const BLOB_STORE_FNS = new Set(["storeTextBlob", "storeJsonBlob"]);

export const findBlobStoreInTransactionViolations = astRule(
  (_, s) => /store(?:Text|Json)Blob/.test(s) && /\.begin\s*\(/.test(s),
  ({ syntax, push }) => {
    const visit = (n: ts.Node, inTx: boolean) => {
      if (isPropCall(n, "begin")) {
        visit(n.expression, inTx);
        for (const a of n.arguments) visit(a, inTx || isFn(a));
        return;
      }
      if (inTx && ts.isCallExpression(n) && BLOB_STORE_FNS.has(calleeName(n)))
        push(
          `${calleeName(n)}() called inside a database .begin() transaction (upload blobs before opening the transaction to avoid holding PG connections/locks during S3 I/O)`,
          n,
        );
      ts.forEachChild(n, (c) => visit(c, inTx));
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
  (f) => f === "apps/kabiro/src/shared/command-error.ts",
);

export function findUnpinnedDockerfileFromViolations(file: string, source: string): string[] {
  const found: string[] = [];
  const stages = new Set(["scratch"]);
  source.split(/\r?\n/).forEach((line, i) => {
    const raw = line.replace(/#.*$/, "").trim();
    if (!/^FROM\s+/i.test(raw)) return;
    const tokens = raw.split(/\s+/).slice(1);
    const idx = tokens.findIndex((t) => !t.startsWith("--"));
    const img = idx >= 0 ? tokens[idx] : undefined;
    if (!img) return;
    const asIdx = tokens.findIndex((t, pos) => pos > idx && t.toUpperCase() === "AS");
    if (!stages.has(img.toLowerCase()) && !img.includes("$") && !/@sha256:[a-f0-9]{64}$/.test(img))
      found.push(
        `Dockerfile FROM image must pin an exact @sha256:<64-hex> digest: ${file}:${i + 1} (${img})`,
      );
    const alias = asIdx >= 0 ? tokens[asIdx + 1] : undefined;
    if (alias) stages.add(alias.toLowerCase());
  });
  return found;
}

function directReturns(fn: ts.ArrowFunction | ts.FunctionExpression) {
  if (!ts.isBlock(fn.body)) {
    const e = unwrap(fn.body);
    return { expressions: [e], single: e };
  }
  const expressions: ts.Expression[] = [];
  for (const s of fn.body.statements)
    visitAst(s, (n) => {
      if (isScopeBoundary(n)) return false;
      if (ts.isReturnStatement(n) && n.expression) {
        expressions.push(unwrap(n.expression));
        return false;
      }
    });
  const first = fn.body.statements[0];
  return {
    expressions,
    single:
      fn.body.statements.length === 1 &&
      expressions.length === 1 &&
      first &&
      ts.isReturnStatement(first)
        ? expressions[0]
        : undefined,
  };
}

function isPropsChain(expr: ts.Expression): boolean {
  if (!ts.isPropertyAccessExpression(expr)) return false;
  let cur: ts.Expression = expr;
  while (ts.isPropertyAccessExpression(cur)) cur = unwrap(cur.expression);
  return isId(cur, "props");
}

const createEffectRule = (
  inspect: (
    n: ts.CallExpression,
    compute: ts.ArrowFunction | ts.FunctionExpression,
    effect: ts.Expression | undefined,
    ctx: AstCtx,
  ) => void,
) =>
  astNodeRule(
    (_, s) => s.includes("createEffect"),
    (n, ctx) => {
      if (!isCall(n, "createEffect") || n.arguments.length < 2) return;
      const [compute, effect] = n.arguments;
      if (compute && isFn(compute)) inspect(n, compute, effect, ctx);
    },
  );

export const findUnmemoizedSolidEffectViolations = createEffectRule(
  (n, compute, effect, { syntax, push }) => {
    const { expressions, single } = directReturns(compute);
    if (expressions.some((e) => ts.isArrayLiteralExpression(e) || ts.isObjectLiteralExpression(e)))
      push(
        "use createChangeEffect from apps/kabiro/src/app/realtime/reads or a memoized createMemo with custom equals instead of inline array/object tuple in createEffect",
        n,
      );
    else if (
      single &&
      isPropsChain(single) &&
      !(effect && isFn(effect) && effect.parameters.length >= 2)
    )
      push(
        `use createChangeEffect(() => ${single.getText(syntax)}, ...) from apps/kabiro/src/app/realtime/reads instead of unmemoized props.* property access in createEffect`,
        n,
      );
  },
);

const isConstOneShot = (expr: ts.Expression) => {
  const u = unwrap(expr);
  return (
    isId(u, "undefined") ||
    [ts.SyntaxKind.NullKeyword, ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword].includes(
      u.kind,
    ) ||
    ts.isNumericLiteral(u) ||
    ts.isStringLiteralLike(u) ||
    ts.isVoidExpression(u)
  );
};

export const findOneShotSolidEffectViolations = createEffectRule(
  (n, compute, _, { syntax, push }) => {
    const { single } = directReturns(compute);
    if (
      (ts.isBlock(compute.body) && !compute.body.statements.length) ||
      (single && isConstOneShot(single))
    )
      push(
        `one-shot createEffect(() => ${single ? single.getText(syntax) : "{}"}, ...) forbidden (use onSettled(() => { ...; return () => ... }) from solid-js)`,
        n,
      );
  },
);

export const findMissingStaleCacheKeyViolations = astNodeRule(
  (_, s) => s.includes("createLiveQuery"),
  (n, { push }) => {
    if (!ts.isCallExpression(n) || calleeName(n) !== "createLiveQuery" || !n.arguments[0]) return;
    const opt = unwrap(n.arguments[0]);
    const hasKey =
      ts.isObjectLiteralExpression(opt) &&
      opt.properties.some(
        (p) =>
          ts.isSpreadAssignment(p) ||
          (propName("name" in p ? p.name : undefined) === "staleCacheKey" &&
            !ts.isSetAccessorDeclaration(p)),
      );
    if (ts.isObjectLiteralExpression(opt) && !hasKey)
      push(
        "createLiveQuery() options must specify staleCacheKey (use staleCacheKey: (scope) => ... or explicitly opt out with staleCacheKey: () => undefined)",
        n,
      );
  },
);

const OBJECT_SHOW_EXACT = new Set(
  "draft entry item proposal detail view snapshot selected".split(" "),
);
const OBJECT_SHOW_SUFFIX = /[a-z](?:Draft|Entry|Item|Proposal|Detail|Snapshot)$/;
const SCALAR_KEY_SUFFIX = /(?:ID|Id|Key|Slug|Name|Kind|Mode|Type|Status|Count|Index|Path|Url|URL)$/;

export const findObjectKeyedShowViolations = astNodeRule(
  (f, s) => f.endsWith(".tsx") && s.includes("<Show") && s.includes("keyed"),
  (n, { syntax, push }) => {
    if (!isJsxTag(n, "Show")) return;
    let hasKeyed = false;
    let whenExpr: ts.Expression | undefined;
    for (const a of n.attributes.properties) {
      if (!ts.isJsxAttribute(a) || !ts.isIdentifier(a.name)) continue;
      if (a.name.text === "keyed") {
        const v = jsxAttrExpr(a);
        hasKeyed ||= !a.initializer || Boolean(v && unwrap(v).kind !== ts.SyntaxKind.FalseKeyword);
      } else if (a.name.text === "when") whenExpr = jsxAttrExpr(a);
    }
    if (!hasKeyed || !whenExpr) return;
    const u = unwrap(whenExpr);
    const callee = ts.isCallExpression(u) ? calleeName(u) : "";
    if (
      ts.isElementAccessExpression(u) ||
      (callee &&
        !SCALAR_KEY_SUFFIX.test(callee) &&
        (OBJECT_SHOW_EXACT.has(callee) || OBJECT_SHOW_SUFFIX.test(callee)))
    )
      push(
        `avoid object-keyed <Show when={${whenExpr.getText(syntax)}} keyed> (key on a scalar ID/key accessor instead so object reference updates do not remount the subtree)`,
        n,
      );
  },
);

export const findRawServerCallReadInEffectViolations = astRule(
  (f, s) =>
    f.endsWith(".tsx") &&
    (s.includes("createEffect") || s.includes("createChangeEffect")) &&
    (s.includes("serverCall") || s.includes("server-functions/")),
  ({ syntax, push }) => {
    const { named: reads, namespaces: ns } = collectImports(
      syntax,
      /(?:^|\/)server-functions\/[^/]+$/,
      (name) => /^(?:get|list)[A-Z]/.test(name),
    );
    const readRef = (expr: ts.Expression): string | null => {
      const u = unwrap(expr);
      if (ts.isIdentifier(u) && reads.has(u.text)) return u.text;
      return isProp(u) &&
        isId(u.expression) &&
        ns.has(u.expression.text) &&
        /^(?:get|list)[A-Z]/.test(u.name.text)
        ? `${u.expression.text}.${u.name.text}`
        : null;
    };
    if (reads.size || ns.size)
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
    const visit = (n: ts.Node, inEffect: boolean) => {
      if (ts.isCallExpression(n)) {
        const enter =
          isId(n.expression, "createEffect") || isId(n.expression, "createChangeEffect");
        if (enter || isId(n.expression, "createLiveQuery")) {
          visit(n.expression, inEffect);
          for (const a of n.arguments) visit(a, enter);
          return;
        }
        if (inEffect) {
          const inner =
            isId(n.expression, "serverCall") && n.arguments[0] ? unwrap(n.arguments[0]) : undefined;
          const callee = inner && ts.isCallExpression(inner) ? calleeName(inner) : "";
          if (/^(?:get|list)[A-Z]/.test(callee)) {
            push(
              `raw serverCall(${callee}(...)) read inside createEffect() forbidden (use createLiveQuery with staleCacheKey from apps/kabiro/src/app/realtime/reads instead)`,
              n,
            );
            return;
          }
          const direct = readRef(n.expression);
          if (direct) {
            push(
              `direct server-function read ${direct}(...) inside createEffect() forbidden (use createLiveQuery with staleCacheKey or a route loader/async createMemo instead)`,
              n,
            );
            return;
          }
        }
      }
      ts.forEachChild(n, (c) => visit(c, inEffect));
    };
    visit(syntax, false);
  },
);

const SOLID_1X_NS = new Set(["use", "on", "attr", "bool"]);

export const findSolidLegacyApiViolations = astNodeRule(
  (f, s) => f.endsWith(".tsx") && (s.includes("classList") || s.includes(":")),
  (n, { push }) => {
    if (!isJsxTag(n) || !/^[a-z]/.test(n.tagName.text)) return;
    for (const a of n.attributes.properties) {
      if (!ts.isJsxAttribute(a)) continue;
      if (isId(a.name, "classList"))
        push(
          `Solid 1.x JSX attribute classList= on <${n.tagName.text}> forbidden (use class= instead)`,
          a,
        );
      else if (ts.isJsxNamespacedName(a.name) && SOLID_1X_NS.has(a.name.namespace.text))
        push(
          `Solid 1.x JSX directive ${a.name.namespace.text}:${a.name.name.text} on <${n.tagName.text}> forbidden in Solid 2.0`,
          a,
        );
    }
  },
);

const ROUTE_PROPS = new Set(
  "component errorComponent pendingComponent notFoundComponent shellComponent".split(" "),
);
const exprHasJsx = (root: ts.Node) =>
  hasDescendant(
    root,
    (n) => ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n) || ts.isJsxFragment(n),
    isClassOrFn,
  );
const hasDirectJsx = (fn: ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression) =>
  !fn.body
    ? false
    : !ts.isBlock(fn.body)
      ? exprHasJsx(fn.body)
      : fn.body.statements.some((s) =>
          hasDescendant(
            s,
            (n) => ts.isReturnStatement(n) && Boolean(n.expression && exprHasJsx(n.expression)),
            isClassOrFn,
          ),
        );

export const findSolidPropsDestructuringViolations = astNodeRule(
  (f, s) => f.endsWith(".tsx") && s.includes("{"),
  (n, { push }) => {
    const check = (
      fn: ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression,
      label: string,
    ) => {
      const p0 = fn.parameters[0];
      if (p0 && ts.isObjectBindingPattern(p0.name) && hasDirectJsx(fn))
        push(
          `props destructuring in Solid JSX component ${label} forbidden (accept props and read props.* to preserve Solid 2.0 reactivity)`,
          p0,
        );
    };
    if (ts.isFunctionDeclaration(n)) {
      if ((n.name && /^[A-Z]/.test(n.name.text)) || hasMod(n, ts.SyntaxKind.DefaultKeyword))
        check(n, n.name?.text ?? "default");
    } else if (
      ((ts.isVariableDeclaration(n) && isId(n.name) && /^[A-Z]/.test(n.name.text)) ||
        (ts.isPropertyAssignment(n) && isId(n.name) && ROUTE_PROPS.has(n.name.text))) &&
      n.initializer
    ) {
      const init = unwrap(n.initializer);
      if (isFn(init)) check(init, n.name.text);
    }
  },
);

export const findServerFunctionValidatorViolations = astRule(
  (_, s) => s.includes("createServerFn"),
  ({ syntax, push }) => {
    const factories = new Set([
      "createServerFn",
      ...collectImports(syntax, "@tanstack/solid-start", (n) => n === "createServerFn").named,
    ]);
    for (const d of topLevelDecls(syntax, true)) {
      if (!d.initializer) continue;
      let cur = unwrap(d.initializer);
      let [isServerFn, hasVal] = [false, false];
      const vArgs: ts.Expression[] = [];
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
          hasVal = true;
          if (cur.arguments[0]) vArgs.push(unwrap(cur.arguments[0]));
        }
        cur = unwrap(cur.expression.expression);
      }
      if (!isServerFn) continue;
      if (!hasVal) {
        push(
          `exported server function ${d.name.text} must declare .validator(...) to validate boundary input`,
          d,
        );
        continue;
      }
      for (const a of vArgs) {
        if (isFn(a) && a.parameters.length === 1 && isId(a.parameters[0]?.name)) {
          const p = a.parameters[0].name.text;
          if (isId(directReturns(a).single, p))
            push(
              `exported server function ${d.name.text} must not use a pass-through identity .validator((${p}) => ${p}) (validate input with Zod)`,
              d,
            );
        }
      }
    }
  },
);

const isClientNetCall = (n: ts.CallExpression): string | null =>
  isId(n.expression, "serverCall") || isId(n.expression, "fetch")
    ? n.expression.text
    : isProp(n.expression, "fetch") &&
        (isId(n.expression.expression, "window") || isId(n.expression.expression, "globalThis"))
      ? "fetch"
      : null;

export const findRawServerEndpointFetchViolations = astNodeRule(
  (_, s) => s.includes("fetch") && s.includes("/_server"),
  (n, { push }) => {
    const isLit = (c: ts.Node) =>
      (ts.isStringLiteralLike(c) ||
        ts.isTemplateHead(c) ||
        ts.isTemplateMiddle(c) ||
        ts.isTemplateTail(c)) &&
      (c.text.includes("/_server/") || c.text === "/_server");
    if (
      ts.isCallExpression(n) &&
      isClientNetCall(n) === "fetch" &&
      n.arguments[0] &&
      hasDescendant(n.arguments[0], isLit, isFnBoundary)
    )
      push(
        'raw fetch("/_server/...") forbidden in product code (call exported createServerFn functions or useServerFn instead)',
        n,
      );
  },
);

export const findClientPollingLoopViolations = astNodeRule(
  (_, s) => s.includes("while") && (s.includes("serverCall") || s.includes("fetch")),
  (n, { push }) => {
    if (!ts.isWhileStatement(n) && !ts.isDoStatement(n)) return;
    let hasAwait = false;
    let first: { callee: string; node: ts.CallExpression } | null = null;
    visitAst(n.statement, (inner) => {
      if (isFnBoundary(inner)) return false;
      if (ts.isAwaitExpression(inner)) hasAwait = true;
      if (ts.isCallExpression(inner) && !first) {
        const callee = isClientNetCall(inner);
        if (callee) first = { callee, node: inner };
      }
    });
    if (hasAwait && first) {
      const hit: { callee: string; node: ts.CallExpression } = first;
      push(
        `client while-loop polling via ${hit.callee}() forbidden (use createLiveQuery + SSE from apps/kabiro/src/app/realtime/reads)`,
        hit.node,
      );
    }
  },
);

export const findStudioMainPreviewSecretViolations = regexRule(
  [
    [
      /["'`]main-preview["'`]/,
      'reading "main-preview" staging environment secrets inside agents/studio is forbidden (use development environment only)',
    ],
  ],
  (f) => !f.startsWith("apps/kabiro/src/agents/studio/"),
);

export function findSandboxedCspImgBeaconViolations(file: string, source: string): string[] {
  const clean = stripComments(source);
  if (!/\bconnect-src\s+'none'/i.test(clean)) return [];
  for (const m of clean.matchAll(/\bimg-src\s+([^;"'`\n>]+)/gi)) {
    const dir = m[1] ?? "";
    if (/(?:^|\s)(?:https?:|\*)/i.test(dir))
      return [
        `sandboxed CSP with connect-src 'none' must not allow external img-src (${dir.trim()}) (prevents image-beacon exfiltration): ${file}`,
      ];
  }
  return [];
}

const MUTATORS = new Set(["add", "set", "delete", "clear"]);
const CONTROLLER_FILE_RE = /^apps\/kabiro\/src\/.*\/controller[^/]*\.ts$/;

export const findControllerModuleMutableCollectionViolations = astRule(
  (f, s) => CONTROLLER_FILE_RE.test(f) && (s.includes("new Set") || s.includes("new Map")),
  ({ syntax, push }) => {
    const cands = new Map<
      string,
      { kind: "Set" | "Map"; isEmpty: boolean; isConst: boolean; node: ts.VariableDeclaration }
    >();
    for (const stmt of syntax.statements) {
      if (!ts.isVariableStatement(stmt)) continue;
      const isConst = Boolean(stmt.declarationList.flags & ts.NodeFlags.Const);
      for (const d of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(d.name) || !d.initializer) continue;
        const init = unwrap(d.initializer);
        if (!ts.isNewExpression(init)) continue;
        const kind = isId(init.expression, "Set")
          ? "Set"
          : isId(init.expression, "Map")
            ? "Map"
            : null;
        if (kind)
          cands.set(d.name.text, { kind, isEmpty: !init.arguments?.length, isConst, node: d });
      }
    }
    if (!cands.size) return;
    const mutated = new Set<string>();
    visitAst(syntax, (n) => {
      if (
        ts.isCallExpression(n) &&
        isProp(n.expression) &&
        MUTATORS.has(n.expression.name.text) &&
        isId(n.expression.expression) &&
        cands.has(n.expression.expression.text)
      )
        mutated.add(n.expression.expression.text);
    });
    for (const [name, { kind, isEmpty, isConst, node }] of cands)
      if (isEmpty || !isConst || mutated.has(name))
        push(
          `module-level mutable ${kind} "${name}" forbidden in controller (scope mutable state inside create*Controller() so instances stay isolated)`,
          node,
        );
  },
);

const isKabiroProc = (expr: ts.Expression) => {
  let cur = unwrap(expr);
  while (ts.isAwaitExpression(cur)) cur = unwrap(cur.expression);
  return isCall(cur, "kabiroProcess");
};

export const findUnusedProcStartViolations = astRule(
  (_, s) => s.includes("kabiroProcess") && s.includes(".start("),
  ({ syntax, push }) => {
    const vars = new Set<string>();
    const started: Array<{ name: string; node: ts.CallExpression }> = [];
    let readsBase = false;
    visitAst(syntax, (n) => {
      if (
        ts.isVariableDeclaration(n) &&
        isId(n.name) &&
        n.initializer &&
        isKabiroProc(n.initializer)
      )
        vars.add(n.name.text);
      else if (
        ts.isBinaryExpression(n) &&
        n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        isId(n.left) &&
        isKabiroProc(n.right)
      )
        vars.add(n.left.text);
      else if (isCall(n, "withOwnedResource")) {
        const [f, c] = n.arguments;
        if (
          f?.getText(syntax).includes("kabiroProcess") &&
          c &&
          isFn(c) &&
          isId(c.parameters[0]?.name)
        )
          vars.add(c.parameters[0].name.text);
      } else if (
        ts.isParameter(n) &&
        isId(n.name) &&
        n.type?.getText(syntax).includes("kabiroProcess")
      )
        vars.add(n.name.text);
    });
    if (!vars.size) return;
    visitAst(syntax, (n) => {
      if (
        isPropCall(n, "start") &&
        isProp(n.expression) &&
        isId(n.expression.expression) &&
        vars.has(n.expression.expression.text)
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
