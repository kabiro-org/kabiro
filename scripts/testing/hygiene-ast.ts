import ts from "typescript";

export const MAX_TS_FILE_LINES = 918;
export const MAX_GO_FILE_LINES = 592;
export const MAX_BROWSER_SPEC_LINES = 479;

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
const hasMod = (n: ts.HasModifiers, k: ts.SyntaxKind) =>
  Boolean(ts.getModifiers(n)?.some((m) => m.kind === k));
const isJsxTag = (
  n: ts.Node,
  tag?: string,
): n is (ts.JsxOpeningElement | ts.JsxSelfClosingElement) & { tagName: ts.Identifier } =>
  (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) && isId(n.tagName, tag);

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

export const findSolidModuleLevelSignalViolations = astRule(
  (_, s) => s.includes("createSignal") || s.includes("createStore"),
  ({ syntax, push }) => {
    for (const stmt of syntax.statements) {
      if (!ts.isVariableStatement(stmt)) continue;
      for (const d of stmt.declarationList.declarations) {
        if (!d.initializer) continue;
        const init = unwrap(d.initializer);
        if (isCall(init, "createSignal") || isCall(init, "createStore"))
          push(
            `module-level ${calleeName(init)}() leaks across SSR requests (scope reactive state inside a component, provider, or lazy client initializer)`,
            d,
          );
      }
    }
  },
);

export const findSolidContextUndefinedDefaultViolations = astNodeRule(
  (_, s) => s.includes("createContext"),
  (n, { push }) => {
    if (!isCall(n, "createContext") || n.arguments.length < 1) return;
    const arg0 = n.arguments[0] ? unwrap(n.arguments[0]) : undefined;
    if (arg0 && isId(arg0, "undefined"))
      push(
        "createContext(undefined) still throws ContextNotFoundError in Solid 2.0 (omit the argument for mandatory contexts or use createContext<T | null>(null) for optional contexts)",
        n,
      );
  },
);

export const findSolidNonReactiveDomHandlerViolations = astNodeRule(
  (f, s) => f.endsWith(".tsx") && /\bon[A-Z]/.test(s),
  (n, { syntax, push }) => {
    if (!isJsxTag(n) || !/^[a-z]/.test(n.tagName.text)) return;
    for (const a of n.attributes.properties) {
      if (!ts.isJsxAttribute(a) || !ts.isIdentifier(a.name) || !/^on[A-Z]/.test(a.name.text))
        continue;
      if (!a.initializer || !ts.isJsxExpression(a.initializer) || !a.initializer.expression)
        continue;
      const expr = unwrap(a.initializer.expression);
      if (isFn(expr)) continue;
      if (isPropsChain(expr) || ts.isConditionalExpression(expr) || ts.isBinaryExpression(expr))
        push(
          `non-reactive native DOM event handler ${a.name.text}={${expr.getText(syntax)}} on <${n.tagName.text}> binds once at mount in Solid 2.0 (wrap in an arrow handler instead)`,
          a,
        );
    }
  },
);

export const findSolidCleanupOnlyOnSettledViolations = astNodeRule(
  (_, s) => s.includes("onSettled"),
  (n, { push }) => {
    if (!isCall(n, "onSettled") || n.arguments.length < 1) return;
    const arg0 = n.arguments[0] ? unwrap(n.arguments[0]) : undefined;
    if (!arg0 || !isFn(arg0)) return;
    const { single } = directReturns(arg0);
    if (single && isFn(single))
      push(
        "cleanup-only onSettled(() => () => ...) skipped if component disposes before first settle (use onCleanup(...) directly)",
        n,
      );
  },
);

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
  (f, s) =>
    s.includes("createServerFn") ||
    (f.startsWith("apps/kabiro/src/platform/server-functions/") && s.includes("z.tuple")),
  ({ file, syntax, push }) => {
    if (file.startsWith("apps/kabiro/src/platform/server-functions/")) {
      visitAst(syntax, (n) => {
        if (
          ts.isCallExpression(n) &&
          isProp(n.expression, "tuple") &&
          isId(n.expression.expression, "z")
        )
          push(
            "positional z.tuple() server function inputs are forbidden (use named z.strictObject({...}), idInput, or noInput)",
            n,
          );
      });
    }
    const factories = new Set([
      "createServerFn",
      ...collectImports(syntax, "@tanstack/solid-start", (n) => n === "createServerFn").named,
    ]);
    for (const d of topLevelDecls(syntax, true)) {
      if (!d.initializer) continue;
      let cur = unwrap(d.initializer);
      let [isServerFn, hasVal, hasAuth] = [false, false, false];
      const vArgs: ts.Expression[] = [];
      while (ts.isCallExpression(cur)) {
        if (isId(cur.expression) && factories.has(cur.expression.text)) {
          isServerFn = true;
          break;
        }
        if (!isProp(cur.expression)) break;
        if (cur.expression.name.text === "middleware") {
          const mArg = cur.arguments[0] ? unwrap(cur.arguments[0]) : undefined;
          if (
            mArg &&
            ts.isArrayLiteralExpression(mArg) &&
            mArg.elements.some(
              (el) => isId(unwrap(el), "authMiddleware") || isId(unwrap(el), "writeMiddleware"),
            )
          )
            hasAuth = true;
        }
        if (
          cur.expression.name.text === "validator" ||
          cur.expression.name.text === "inputValidator"
        ) {
          hasVal = true;
          if (cur.arguments[0]) vArgs.push(unwrap(cur.arguments[0]));
        }
        cur = unwrap(cur.expression.expression);
      }
      if (!isServerFn || !ts.isCallExpression(cur)) continue;
      if (
        file.startsWith("apps/kabiro/src/platform/server-functions/") &&
        d.name.text !== "getBootstrap" &&
        !hasAuth
      )
        push(
          `exported server function ${d.name.text} must attach authMiddleware or writeMiddleware (only getBootstrap is public)`,
          d,
        );
      const arg0 = cur.arguments[0] ? unwrap(cur.arguments[0]) : undefined;
      if (arg0 && ts.isObjectLiteralExpression(arg0)) {
        for (const p of arg0.properties) {
          if (ts.isPropertyAssignment(p) && isId(p.name, "strict")) {
            const val = unwrap(p.initializer);
            const disables =
              val.kind === ts.SyntaxKind.FalseKeyword ||
              (ts.isObjectLiteralExpression(val) &&
                val.properties.some(
                  (sp) =>
                    ts.isPropertyAssignment(sp) &&
                    unwrap(sp.initializer).kind === ts.SyntaxKind.FalseKeyword,
                ));
            if (disables)
              push(
                `exported server function ${d.name.text} must not disable strict serialization checks (use JsonObject/JsonValue instead of unknown)`,
                p,
              );
          }
        }
      }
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
