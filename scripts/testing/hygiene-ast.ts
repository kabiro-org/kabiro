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
const isJsx = (n: ts.Node) =>
  ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n) || ts.isJsxFragment(n);
const ROUTE_PROPS = new Set(
  "component errorComponent pendingComponent notFoundComponent shellComponent".split(" "),
);
const MUTATORS = new Set(["add", "set", "delete", "clear"]);

const walkAst = (root: ts.Node, fn: (n: ts.Node) => boolean | undefined) => {
  const go = (n: ts.Node) => {
    if (fn(n) !== false) ts.forEachChild(n, go);
  };
  go(root);
};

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

function collectNamedImports(sf: ts.SourceFile, mod: RegExp, target: string) {
  const named = new Set<string>();
  for (const s of sf.statements) {
    if (
      !ts.isImportDeclaration(s) ||
      !ts.isStringLiteral(s.moduleSpecifier) ||
      s.importClause?.isTypeOnly ||
      !mod.test(s.moduleSpecifier.text)
    )
      continue;
    const b = s.importClause?.namedBindings;
    if (b && ts.isNamedImports(b))
      for (const el of b.elements)
        if (!el.isTypeOnly && (el.propertyName ?? el.name).text === target) named.add(el.name.text);
  }
  return named;
}

function singleReturn(fn: ts.ArrowFunction | ts.FunctionExpression) {
  if (!ts.isBlock(fn.body)) return unwrap(fn.body);
  const first = fn.body.statements[0];
  return fn.body.statements.length === 1 && first && ts.isReturnStatement(first) && first.expression
    ? unwrap(first.expression)
    : undefined;
}

function isPropsChain(expr: ts.Expression) {
  if (!ts.isPropertyAccessExpression(expr)) return false;
  let c: ts.Expression = expr;
  while (ts.isPropertyAccessExpression(c)) c = unwrap(c.expression);
  return isId(c, "props");
}

function resolveBindings(sf: ts.SourceFile) {
  const scopes = new Map<ts.Node, Map<string, ts.Node>>();
  const imports = new Map<ts.Node, { module: string; name: string }>();
  const isScope = (n: ts.Node) => ts.isSourceFile(n) || ts.isBlock(n) || isFnB(n);
  const scopeOf = (n: ts.Node): ts.Node => {
    let scope = n;
    while (!isScope(scope) && scope.parent) scope = scope.parent;
    return scope;
  };
  const bind = (name: ts.BindingName, declaration: ts.Node) => {
    if (!ts.isIdentifier(name)) {
      for (const el of name.elements) if (ts.isBindingElement(el)) bind(el.name, declaration);
      return;
    }
    const scope = scopeOf(declaration.parent);
    let names = scopes.get(scope);
    if (!names) {
      names = new Map();
      scopes.set(scope, names);
    }
    names.set(name.text, declaration);
  };
  walkAst(sf, (n) => {
    if (ts.isVariableDeclaration(n) || ts.isParameter(n)) bind(n.name, n);
    else if ((ts.isFunctionDeclaration(n) || ts.isClassDeclaration(n)) && n.name) bind(n.name, n);
    else if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier)) {
      const module = n.moduleSpecifier.text;
      const clause = n.importClause;
      if (!clause || clause.isTypeOnly) return;
      const add = (name: ts.Identifier, node: ts.Node, exported: string) => {
        bind(name, node);
        imports.set(node, { module, name: exported });
      };
      if (clause.name) add(clause.name, clause, "default");
      const bindings = clause.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) add(bindings.name, bindings, "*");
      else if (bindings)
        for (const el of bindings.elements)
          if (!el.isTypeOnly) add(el.name, el, (el.propertyName ?? el.name).text);
    }
  });
  const declaration = (id: ts.Identifier): ts.Node | undefined => {
    let scope: ts.Node | undefined = id.parent;
    while (scope) {
      const found = scopes.get(scope)?.get(id.text);
      if (found) return found;
      scope = scope.parent;
    }
  };
  const imported = (expression: ts.Expression) => {
    const expr = unwrap(expression);
    const id = isId(expr) ? expr : isProp(expr) && isId(expr.expression) ? expr.expression : null;
    const node = id && declaration(id);
    const binding = node && imports.get(node);
    if (!binding) return undefined;
    return isProp(expr) && binding.name === "*"
      ? { module: binding.module, name: expr.name.text }
      : isId(expr) && binding.name !== "*"
        ? binding
        : undefined;
  };
  const solid = (expr: ts.Expression, name: string) => {
    const binding = imported(expr);
    return binding
      ? binding.module === "solid-js" && binding.name === name
      : isId(expr, name) && !declaration(expr);
  };
  const rpc = (expr: ts.Expression) => {
    const binding = imported(expr);
    return Boolean(
      binding && /(?:^|\/)rpc\/client$/.test(binding.module) && binding.name === "rpc",
    );
  };
  return { declaration, solid, rpc };
}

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

const isRpcLit = (c: ts.Node) =>
  (ts.isStringLiteralLike(c) ||
    ts.isTemplateHead(c) ||
    ts.isTemplateMiddle(c) ||
    ts.isTemplateTail(c)) &&
  (c.text.includes("/_rpc/") || c.text === "/_rpc");

export function checkFileAst(
  file: string,
  src: string,
  browser: boolean,
  v: string[],
  allowProcessRegistry = false,
): void {
  const isTsx = file.endsWith(".tsx");
  const isAppRpc = /^apps\/kabiro\/src\/platform\/rpc\/procedures(?:-[^/]+)?\.ts$/.test(file);
  const checkPoll = browser && /\b(?:while|for|setInterval|setTimeout)\s*\(/.test(src);
  const checkTransactions = !browser && /\.\s*transaction\s*\(/.test(src);
  const checkMut =
    !browser &&
    !allowProcessRegistry &&
    /^apps\/kabiro\/src\/.*\.ts$/.test(file) &&
    /new\s+(?:Set|Map)\b/.test(src);
  if (
    !isTsx &&
    !isAppRpc &&
    !checkPoll &&
    !checkMut &&
    !checkTransactions &&
    !/createEffect|createMemo|createSignal|createStore|createContext|onSettled|\/_rpc/.test(src)
  )
    return;

  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, isTsx ? 4 : 3);
  const bindings = resolveBindings(sf);
  const netCall = (n: ts.CallExpression) =>
    isId(n.expression, "fetch") ||
    (isProp(n.expression, "fetch") &&
      (isId(n.expression.expression, "window") || isId(n.expression.expression, "globalThis")))
      ? "fetch"
      : isProp(n.expression) &&
          (bindings.rpc(n.expression.expression) ||
            (isId(n.expression.expression, "rpc") &&
              !bindings.declaration(n.expression.expression)))
        ? `rpc.${n.expression.name.text}`
        : null;
  const push = (m: string, n: ts.Node) => void v.push(`${m}: ${file}:${lineOf(sf, n)}`);
  const publicRpcFns = isAppRpc
    ? new Set(["publicProcedure", ...collectNamedImports(sf, /^\.\/server$/, "publicProcedure")])
    : new Set<string>();
  const muts = new Map<string, { kind: string; bad: boolean; node: ts.VariableDeclaration }>();
  const state = new Map<ts.Node, { setter: string | undefined; store: string | undefined }>();
  walkAst(sf, (n) => {
    if (!ts.isVariableDeclaration(n) || !n.initializer) return;
    const init = unwrap(n.initializer);
    if (!ts.isCallExpression(init)) return;
    const signal = bindings.solid(init.expression, "createSignal");
    const store = bindings.solid(init.expression, "createStore");
    if ((!signal && !store) || !ts.isArrayBindingPattern(n.name)) return;
    const [value, setter] = n.name.elements;
    state.set(n, {
      setter:
        setter && ts.isBindingElement(setter) && isId(setter.name) ? setter.name.text : undefined,
      store:
        store && value && ts.isBindingElement(value) && isId(value.name)
          ? value.name.text
          : undefined,
    });
  });
  const stateTarget = (expr: ts.Expression, setter: boolean) => {
    let root = unwrap(expr);
    if (!setter)
      while (ts.isPropertyAccessExpression(root) || ts.isElementAccessExpression(root))
        root = unwrap(root.expression);
    if (!isId(root)) return false;
    const declaration = bindings.declaration(root);
    const entry = declaration && state.get(declaration);
    return Boolean(entry && root.text === (setter ? entry.setter : entry.store));
  };
  const functionOf = (expr: ts.Expression) => {
    const value = unwrap(expr);
    if (isFn(value)) return value;
    if (!isId(value)) return undefined;
    const declaration = bindings.declaration(value);
    if (declaration && ts.isFunctionDeclaration(declaration)) return declaration;
    if (declaration && ts.isVariableDeclaration(declaration) && declaration.initializer) {
      const init = unwrap(declaration.initializer);
      if (isFn(init)) return init;
    }
    return undefined;
  };

  for (const st of sf.statements) {
    if (!ts.isVariableStatement(st)) continue;
    const isConst = Boolean(st.declarationList.flags & ts.NodeFlags.Const);
    for (const d of st.declarationList.declarations) {
      if (!d.initializer) continue;
      const init = unwrap(d.initializer);
      if (
        ts.isCallExpression(init) &&
        (bindings.solid(init.expression, "createSignal") ||
          bindings.solid(init.expression, "createStore"))
      )
        push(
          `unowned module-level ${bindings.solid(init.expression, "createSignal") ? "createSignal" : "createStore"}() forbidden (wrap in createRoot)`,
          d,
        );
      if (checkMut && ts.isIdentifier(d.name) && ts.isNewExpression(init)) {
        const k = isId(init.expression, "Set") ? "Set" : isId(init.expression, "Map") ? "Map" : "";
        if (k) muts.set(d.name.text, { kind: k, bad: !isConst, node: d });
      }
    }
  }

  const checkReads =
    browser &&
    /(?:create(?:Change)?Effect|onSettled)/.test(src) &&
    /platform\/rpc\/client/.test(src);
  const rpcNames = checkReads
    ? collectNamedImports(sf, /(?:^|\/)platform\/rpc\/client$/, "rpc")
    : new Set<string>();
  const checkProps = (
    fn: ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression,
    name: string,
  ) => {
    const p0 = fn.parameters[0];
    if (p0 && ts.isObjectBindingPattern(p0.name) && hasJsx(fn))
      push(`props destructuring in <${name}> breaks Solid 2.0 reactivity`, p0);
  };

  const walk = (n: ts.Node, inEffect: boolean): void => {
    if (
      checkPoll &&
      (ts.isWhileStatement(n) || ts.isDoStatement(n) || (ts.isForStatement(n) && !n.condition))
    ) {
      let hasAwait = false;
      let hit: { c: string; n: ts.CallExpression } | null = null;
      walkAst(n.statement, (inner) => {
        if (isFnB(inner)) return false;
        if (ts.isAwaitExpression(inner)) hasAwait = true;
        if (!hit && ts.isCallExpression(inner)) {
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
      if (checkTransactions && isProp(n.expression, "transaction") && n.arguments[0]) {
        const callback = functionOf(n.arguments[0]);
        if (callback?.body)
          walkAst(callback.body, (inner) => {
            if (!ts.isCallExpression(inner)) return;
            if (
              isId(inner.expression, "fetch") ||
              (isProp(inner.expression) &&
                isId(inner.expression.expression, "Bun") &&
                /^(?:spawn|spawnSync)$/.test(inner.expression.name.text))
            )
              push("direct network/process I/O inside transaction() forbidden", inner);
          });
      }
      if (bindings.solid(n.expression, "createMemo") && n.arguments[0]) {
        const callback = unwrap(n.arguments[0]);
        if (isFn(callback))
          walkAst(callback.body, (inner) => {
            if (isFnB(inner)) return false;
            const mutation =
              (ts.isCallExpression(inner) && stateTarget(inner.expression, true)) ||
              (ts.isBinaryExpression(inner) &&
                inner.operatorToken.kind >= SK.FirstAssignment &&
                inner.operatorToken.kind <= SK.LastAssignment &&
                stateTarget(inner.left, false)) ||
              ((ts.isPrefixUnaryExpression(inner) || ts.isPostfixUnaryExpression(inner)) &&
                (inner.operator === SK.PlusPlusToken || inner.operator === SK.MinusMinusToken) &&
                stateTarget(inner.operand, false));
            if (mutation) push("state mutation inside createMemo() forbidden", inner);
          });
      }
      if (
        checkPoll &&
        (isId(n.expression, "setInterval") ||
          isId(n.expression, "setTimeout") ||
          (isProp(n.expression) &&
            /^(?:setInterval|setTimeout)$/.test(n.expression.name.text) &&
            (isId(n.expression.expression, "window") ||
              isId(n.expression.expression, "globalThis")))) &&
        n.arguments[0]
      ) {
        const callback = functionOf(n.arguments[0]);
        if (callback?.body) {
          const interval = isId(n.expression, "setInterval") || isProp(n.expression, "setInterval");
          const recursive = hasDesc(
            callback.body,
            (inner) =>
              ts.isCallExpression(inner) &&
              inner.arguments[0] !== undefined &&
              (isId(inner.expression, "setTimeout") || isProp(inner.expression, "setTimeout")) &&
              functionOf(inner.arguments[0]) === callback,
          );
          if (interval || recursive)
            walkAst(callback.body, (inner) => {
              if (isFnB(inner)) return false;
              if (ts.isCallExpression(inner)) {
                const call = netCall(inner);
                if (call) push(`client timer polling via ${call}() forbidden`, inner);
              }
            });
        }
      }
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
      if (
        isId(n.expression, "createContext") &&
        n.arguments[0] &&
        isId(unwrap(n.arguments[0]), "undefined")
      )
        push("createContext(undefined) throws in Solid 2.0", n);
      else if (isId(n.expression, "onSettled") && n.arguments[0]) {
        const a0 = unwrap(n.arguments[0]);
        const ret = isFn(a0) ? singleReturn(a0) : undefined;
        if (ret && isFn(ret)) push("cleanup-only onSettled forbidden (use onCleanup)", n);
      } else if (
        file !== "apps/kabiro/src/platform/rpc/client.ts" &&
        netCall(n) === "fetch" &&
        n.arguments[0] &&
        hasDesc(n.arguments[0], isRpcLit, isFnB)
      )
        push('raw fetch("/_rpc/...") forbidden', n);

      if (checkReads) {
        const enter =
          isId(n.expression, "createEffect") ||
          isId(n.expression, "createChangeEffect") ||
          isId(n.expression, "onSettled");
        if (enter || isId(n.expression, "createAsyncRead")) {
          walk(n.expression, inEffect);
          for (const a of n.arguments) walk(a, enter);
          return;
        }
        const u = inEffect ? unwrap(n.expression) : undefined;
        if (
          u &&
          isProp(u) &&
          isId(u.expression) &&
          rpcNames.has(u.expression.text) &&
          /^(?:get|list)[A-Z]/.test(u.name.text)
        ) {
          push(`direct RPC ${u.expression.text}.${u.name.text}() in createEffect forbidden`, n);
          return;
        }
      }
    } else if (isTsx) {
      if (
        (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) &&
        isId(n.tagName) &&
        /^[a-z]/.test(n.tagName.text)
      ) {
        for (const a of n.attributes.properties) {
          if (
            !ts.isJsxAttribute(a) ||
            ts.isJsxNamespacedName(a.name) ||
            !/^on[A-Z]/.test(a.name.text) ||
            !a.initializer ||
            !ts.isJsxExpression(a.initializer) ||
            !a.initializer.expression
          )
            continue;
          const expr = unwrap(a.initializer.expression);
          if (
            !isFn(expr) &&
            (isPropsChain(expr) || ts.isConditionalExpression(expr) || ts.isBinaryExpression(expr))
          )
            push(`non-reactive DOM handler ${a.name.text} on <${n.tagName.text}>`, a);
        }
      } else if (
        ts.isFunctionDeclaration(n) &&
        ((n.name && /^[A-Z]/.test(n.name.text)) ||
          ts.getModifiers(n)?.some((m) => m.kind === SK.DefaultKeyword))
      ) {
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
    if (bad) push(`module-level mutable ${kind} "${name}" forbidden in server module`, node);
}
