import ts from "typescript";

const SK = ts.SyntaxKind;
const lineOf = (sf: ts.SourceFile, n: ts.Node) =>
  sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
const isId = (n: ts.Node | undefined, t?: string): n is ts.Identifier =>
  Boolean(n && ts.isIdentifier(n) && (t === undefined || n.text === t));
const isProp = (n: ts.Node | undefined, k?: string): n is ts.PropertyAccessExpression =>
  Boolean(n && ts.isPropertyAccessExpression(n) && (k === undefined || n.name.text === k));
const isFn = (n: ts.Node): n is ts.ArrowFunction | ts.FunctionExpression =>
  ts.isArrowFunction(n) || ts.isFunctionExpression(n);
const isFnB = (n: ts.Node) => isFn(n) || ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n);
const isClsFn = (n: ts.Node) => isFnB(n) || ts.isClassExpression(n) || ts.isClassDeclaration(n);

function walkAst(root: ts.Node, fn: (n: ts.Node) => boolean | undefined) {
  const go = (n: ts.Node) => {
    if (fn(n) !== false) ts.forEachChild(n, go);
  };
  go(root);
}

function hasDesc(root: ts.Node, pred: (n: ts.Node) => boolean, stop?: (n: ts.Node) => boolean) {
  let hit = false;
  walkAst(root, (n) => {
    if (hit || pred(n)) {
      hit = true;
      return false;
    }
    if (stop?.(n)) return false;
  });
  return hit;
}

function unwrap(e: ts.Expression): ts.Expression {
  let c = e;
  while (
    ts.isParenthesizedExpression(c) ||
    ts.isAsExpression(c) ||
    ts.isSatisfiesExpression(c) ||
    ts.isNonNullExpression(c)
  )
    c = c.expression;
  return c;
}

function collectNamedImports(
  sf: ts.SourceFile,
  mod: string | RegExp,
  keep?: (n: string) => boolean,
) {
  const named = new Set<string>();
  for (const s of sf.statements) {
    if (
      !ts.isImportDeclaration(s) ||
      !ts.isStringLiteral(s.moduleSpecifier) ||
      s.importClause?.isTypeOnly
    )
      continue;
    const sp = s.moduleSpecifier.text;
    const b = (typeof mod === "string" ? sp === mod : mod.test(sp))
      ? s.importClause?.namedBindings
      : undefined;
    if (b && ts.isNamedImports(b))
      for (const el of b.elements)
        if (!el.isTypeOnly && (!keep || keep((el.propertyName ?? el.name).text)))
          named.add(el.name.text);
  }
  return named;
}

function directReturns(fn: ts.ArrowFunction | ts.FunctionExpression) {
  if (!ts.isBlock(fn.body)) {
    const e = unwrap(fn.body);
    return { exprs: [e], single: e };
  }
  const exprs: ts.Expression[] = [];
  for (const s of fn.body.statements)
    walkAst(s, (n) => {
      if (isClsFn(n) || ts.isGetAccessorDeclaration(n) || ts.isSetAccessorDeclaration(n))
        return false;
      if (ts.isReturnStatement(n) && n.expression) {
        exprs.push(unwrap(n.expression));
        return false;
      }
    });
  const first = fn.body.statements[0];
  const one =
    fn.body.statements.length === 1 && exprs.length === 1 && first && ts.isReturnStatement(first);
  return { exprs, single: one ? exprs[0] : undefined };
}

function isPropsChain(expr: ts.Expression) {
  if (!ts.isPropertyAccessExpression(expr)) return false;
  let c: ts.Expression = expr;
  while (ts.isPropertyAccessExpression(c)) c = unwrap(c.expression);
  return isId(c, "props");
}

const netCall = (n: ts.CallExpression) =>
  isId(n.expression, "fetch")
    ? "fetch"
    : isProp(n.expression) && isId(n.expression.expression, "rpc")
      ? `rpc.${n.expression.name.text}`
      : isProp(n.expression, "fetch") &&
          (isId(n.expression.expression, "window") || isId(n.expression.expression, "globalThis"))
        ? "fetch"
        : null;

const SOLID_1X = new Set(["use", "on", "attr", "bool"]);
const ROUTE_PROPS = new Set(
  "component errorComponent pendingComponent notFoundComponent shellComponent".split(" "),
);
const MUTATORS = new Set(["add", "set", "delete", "clear"]);
const isJsx = (n: ts.Node) =>
  ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n) || ts.isJsxFragment(n);
const hasJsx = (fn: ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression) =>
  !fn.body
    ? false
    : !ts.isBlock(fn.body)
      ? hasDesc(fn.body, isJsx, isClsFn)
      : fn.body.statements.some((s) =>
          hasDesc(
            s,
            (n) =>
              ts.isReturnStatement(n) &&
              Boolean(n.expression && hasDesc(n.expression, isJsx, isClsFn)),
            isClsFn,
          ),
        );

export function checkFileAst(file: string, src: string, browser: boolean, v: string[]): void {
  const isTsx = file.endsWith(".tsx");
  const isAppRpc = /^apps\/kabiro\/src\/platform\/rpc\/procedures(?:-[^/]+)?\.ts$/.test(file);
  const checkPoll = browser && src.includes("while") && /fetch|\brpc\./.test(src);
  const checkMut =
    /^apps\/kabiro\/src\/.*\/controller[^/]*\.ts$/.test(file) && /new (?:Set|Map)/.test(src);
  if (
    !isTsx &&
    !isAppRpc &&
    !checkPoll &&
    !checkMut &&
    !/createEffect|createSignal|createStore|createContext|onSettled|\/_rpc/.test(src)
  )
    return;

  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, isTsx ? 4 : 3);
  const push = (m: string, n: ts.Node) => {
    v.push(`${m}: ${file}:${lineOf(sf, n)}`);
  };

  const publicRpcFns = isAppRpc
    ? new Set([
        "publicProcedure",
        ...collectNamedImports(sf, /^\.\/server$/, (n) => n === "publicProcedure"),
      ])
    : new Set<string>();
  const muts = new Map<string, { kind: string; bad: boolean; node: ts.VariableDeclaration }>();

  for (const st of sf.statements) {
    if (!ts.isVariableStatement(st)) continue;
    const isConst = Boolean(st.declarationList.flags & ts.NodeFlags.Const);
    for (const d of st.declarationList.declarations) {
      if (!d.initializer) continue;
      const init = unwrap(d.initializer);
      if (
        ts.isCallExpression(init) &&
        (isId(init.expression, "createSignal") || isId(init.expression, "createStore"))
      )
        push(`unowned module-level ${init.expression.text}() forbidden (wrap in createRoot)`, d);
      if (checkMut && ts.isIdentifier(d.name) && ts.isNewExpression(init)) {
        const k = isId(init.expression, "Set") ? "Set" : isId(init.expression, "Map") ? "Map" : "";
        if (k)
          muts.set(d.name.text, { kind: k, bad: !isConst || !init.arguments?.length, node: d });
      }
    }
  }

  const checkReads =
    isTsx && /create(?:Change)?Effect/.test(src) && /platform\/rpc\/client/.test(src);
  const rpcNames = checkReads
    ? collectNamedImports(sf, /(?:^|\/)platform\/rpc\/client$/, (n) => n === "rpc")
    : new Set<string>();
  const readRef = (e: ts.Expression): string | null => {
    const u = unwrap(e);
    return isProp(u) &&
      isId(u.expression) &&
      rpcNames.has(u.expression.text) &&
      /^(?:get|list)[A-Z]/.test(u.name.text)
      ? `${u.expression.text}.${u.name.text}`
      : null;
  };

  const checkProps = (
    fn: ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression,
    name: string,
  ) => {
    const p0 = fn.parameters[0];
    if (p0 && ts.isObjectBindingPattern(p0.name) && hasJsx(fn))
      push(`props destructuring in <${name}> breaks Solid 2.0 reactivity`, p0);
  };
  const isRpcLit = (c: ts.Node) =>
    (ts.isStringLiteralLike(c) ||
      ts.isTemplateHead(c) ||
      ts.isTemplateMiddle(c) ||
      ts.isTemplateTail(c)) &&
    (c.text.includes("/_rpc/") || c.text === "/_rpc");

  const walk = (n: ts.Node, inEffect: boolean): void => {
    if (checkPoll && (ts.isWhileStatement(n) || ts.isDoStatement(n))) {
      let hasAwait = false;
      let hit: { c: string; n: ts.CallExpression } | null = null;
      walkAst(n.statement, (inner) => {
        if (isFnB(inner)) return false;
        if (ts.isAwaitExpression(inner)) hasAwait = true;
        if (ts.isCallExpression(inner) && !hit) {
          const c = netCall(inner);
          if (c) hit = { c, n: inner };
        }
      });
      if (hasAwait && hit) {
        const h: { c: string; n: ts.CallExpression } = hit;
        push(`client while-loop polling via ${h.c}() forbidden`, h.n);
      }
    }
    if (ts.isCallExpression(n)) {
      if (
        muts.size &&
        isProp(n.expression) &&
        MUTATORS.has(n.expression.name.text) &&
        isId(n.expression.expression)
      ) {
        const entry = muts.get(n.expression.expression.text);
        if (entry) entry.bad = true;
      }
      if (isAppRpc && isProp(n.expression, "tuple") && isId(n.expression.expression, "z"))
        push("z.tuple() RPC input forbidden", n);
      if (
        isAppRpc &&
        ts.isIdentifier(n.expression) &&
        publicRpcFns.has(n.expression.text) &&
        !(ts.isPropertyAssignment(n.parent) && isId(n.parent.name, "getBootstrap"))
      )
        push("publicProcedure() only allowed for getBootstrap", n);
      if (isId(n.expression, "createEffect")) {
        if (n.arguments.length < 2) {
          push("Solid 1.x single-arg createEffect forbidden", n);
        } else {
          const [comp, eff] = n.arguments;
          if (comp && isFn(comp)) {
            const { exprs, single } = directReturns(comp);
            const u = single ? unwrap(single) : undefined;
            const isConst =
              u &&
              (isId(u, "undefined") ||
                [SK.NullKeyword, SK.TrueKeyword, SK.FalseKeyword].includes(u.kind) ||
                ts.isNumericLiteral(u) ||
                ts.isStringLiteralLike(u) ||
                ts.isVoidExpression(u));
            if ((ts.isBlock(comp.body) && !comp.body.statements.length) || isConst)
              push("one-shot createEffect forbidden (use onSettled)", n);
            if (
              exprs.some((e) => ts.isArrayLiteralExpression(e) || ts.isObjectLiteralExpression(e))
            )
              push("inline array/object in createEffect forbidden", n);
            else if (
              single &&
              isPropsChain(single) &&
              !(eff && isFn(eff) && eff.parameters.length >= 2)
            )
              push(`unmemoized ${single.getText(sf)} in createEffect`, n);
          }
        }
      } else if (
        isId(n.expression, "createContext") &&
        n.arguments[0] &&
        isId(unwrap(n.arguments[0]), "undefined")
      ) {
        push("createContext(undefined) throws in Solid 2.0", n);
      } else if (isId(n.expression, "onSettled") && n.arguments[0]) {
        const a0 = unwrap(n.arguments[0]);
        if (isFn(a0)) {
          const ret = directReturns(a0).single;
          if (ret && isFn(ret)) push("cleanup-only onSettled forbidden (use onCleanup)", n);
        }
      } else if (
        file !== "apps/kabiro/src/platform/rpc/client.ts" &&
        netCall(n) === "fetch" &&
        n.arguments[0] &&
        hasDesc(n.arguments[0], isRpcLit, isFnB)
      ) {
        push('raw fetch("/_rpc/...") forbidden', n);
      }

      if (checkReads) {
        const enter =
          isId(n.expression, "createEffect") || isId(n.expression, "createChangeEffect");
        if (enter || isId(n.expression, "createAsyncRead")) {
          walk(n.expression, inEffect);
          for (const a of n.arguments) walk(a, enter);
          return;
        }
        if (inEffect) {
          const direct = readRef(n.expression);
          if (direct) {
            push(`direct RPC ${direct}() in createEffect forbidden`, n);
            return;
          }
        }
      }
    } else if (isTsx) {
      if (
        (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) &&
        isId(n.tagName) &&
        /^[a-z]/.test(n.tagName.text)
      ) {
        const tag = n.tagName.text;
        for (const a of n.attributes.properties) {
          if (!ts.isJsxAttribute(a)) continue;
          if (ts.isJsxNamespacedName(a.name)) {
            if (SOLID_1X.has(a.name.namespace.text))
              push(`Solid 1.x ${a.name.namespace.text}:${a.name.name.text} on <${tag}>`, a);
          } else if (a.name.text === "classList") {
            push(`Solid 1.x classList= on <${tag}>`, a);
          } else if (
            /^on[A-Z]/.test(a.name.text) &&
            a.initializer &&
            ts.isJsxExpression(a.initializer) &&
            a.initializer.expression
          ) {
            const expr = unwrap(a.initializer.expression);
            if (
              !isFn(expr) &&
              (isPropsChain(expr) ||
                ts.isConditionalExpression(expr) ||
                ts.isBinaryExpression(expr))
            )
              push(`non-reactive DOM handler ${a.name.text} on <${tag}>`, a);
          }
        }
      } else if (ts.isFunctionDeclaration(n)) {
        if (
          (n.name && /^[A-Z]/.test(n.name.text)) ||
          ts.getModifiers(n)?.some((m) => m.kind === SK.DefaultKeyword)
        )
          checkProps(n, n.name?.text ?? "default");
      } else if (
        ((ts.isVariableDeclaration(n) && isId(n.name) && /^[A-Z]/.test(n.name.text)) ||
          (ts.isPropertyAssignment(n) && isId(n.name) && ROUTE_PROPS.has(n.name.text))) &&
        n.initializer
      ) {
        const init = unwrap(n.initializer);
        if (isFn(init)) checkProps(init, n.name.text);
      }
    }
    ts.forEachChild(n, (c) => walk(c, inEffect));
  };
  walk(sf, false);

  for (const [name, { kind, bad, node }] of muts)
    if (bad) push(`module-level mutable ${kind} "${name}" forbidden in controller`, node);
}
