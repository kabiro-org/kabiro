import { relative, resolve } from "node:path";
import ts from "typescript";

type FunctionBody = ts.FunctionLikeDeclaration & { body: ts.ConciseBody };
type Provenance = boolean | Map<string, Provenance>;
const provenanceKey = (value: Provenance | undefined): string =>
  value instanceof Map
    ? `{${[...value].map(([key, nested]) => `${key}:${provenanceKey(nested)}`).join(",")}}`
    : String(value ?? "?");
const hasBody = (node: ts.Node): node is FunctionBody =>
  ts.isFunctionLike(node) && "body" in node && Boolean(node.body);
const production = (file: string) =>
  /^(apps\/kabiro\/src\/|packages\/)/.test(file) &&
  !/\.(test|spec)\.[cm]?tsx?$|(?:\.generated|routeTree\.gen)\.ts$/.test(file);
const forbiddenFiles = new Set([
  "apps/kabiro/src/platform/secrets/openbao.ts",
  "apps/kabiro/src/platform/storage/objects.ts",
  "apps/kabiro/src/coding/runtime/substrate-control.ts",
  "apps/kabiro/src/coding/runtime/hub.ts",
  "apps/kabiro/src/coding/runtime/git-http.ts",
  "apps/kabiro/src/agents/agent/opencode-adapter.ts",
]);
const forbidden = (file: string) => file.startsWith("packages/forge/") || forbiddenFiles.has(file);

/** Use one lazily checked Program: resolve only calls reachable from transaction roots. */
export function transactionProgram(root: string): ts.Program {
  const configPath = resolve(root, "tsconfig.json");
  const config = ts.readConfigFile(configPath, ts.sys.readFile);
  if (config.error)
    throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, "\n"));
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
  const error = parsed.errors[0];
  if (error) throw new Error(ts.flattenDiagnosticMessageText(error.messageText, "\n"));
  // All local production files are roots, so imported implementations still resolve.
  // Do not load/type-check thousands of third-party declarations for a local call graph.
  return ts.createProgram(
    parsed.fileNames.filter((file) => production(relative(root, file))),
    {
      ...parsed.options,
      noResolve: true,
      types: [],
      lib: [],
    },
  );
}

export function checkTransactionIO(program: ts.Program, root: string): string[] {
  const checker = program.getTypeChecker();
  const path = (node: ts.Node) => relative(root, node.getSourceFile().fileName);
  const location = (node: ts.Node) =>
    `${path(node)}:${node.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
  const symbolCache = new Map<ts.Expression, readonly ts.Declaration[]>();
  const symbols = (expression: ts.Expression): readonly ts.Declaration[] => {
    const cached = symbolCache.get(expression);
    if (cached) return cached;
    let symbol = checker.getSymbolAtLocation(
      ts.isPropertyAccessExpression(expression) ? expression.name : expression,
    );
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
    const declarations = symbol?.declarations ?? [];
    symbolCache.set(expression, declarations);
    return declarations;
  };
  const functions = (expression: ts.Expression, seen = new Set<ts.Node>()): FunctionBody[] => {
    if (seen.has(expression)) return [];
    seen.add(expression);
    if (hasBody(expression)) return [expression];
    if (
      ts.isParenthesizedExpression(expression) ||
      ts.isAsExpression(expression) ||
      ts.isNonNullExpression(expression)
    )
      return functions(expression.expression, seen);
    const result: FunctionBody[] = [];
    for (const declaration of symbols(expression)) {
      if (hasBody(declaration)) result.push(declaration);
      else if (
        (ts.isVariableDeclaration(declaration) ||
          ts.isPropertyAssignment(declaration) ||
          ts.isPropertyDeclaration(declaration)) &&
        declaration.initializer
      )
        result.push(...functions(declaration.initializer, seen));
    }
    return result;
  };
  const poolCache = new Map<ts.Expression, boolean>();
  const poolType = (expression: ts.Expression): boolean => {
    const cached = poolCache.get(expression);
    if (cached !== undefined) return cached;
    if (ts.isPropertyAccessExpression(expression) && expression.name.text === "db") return true;
    if (
      ts.isElementAccessExpression(expression) &&
      ts.isStringLiteral(expression.argumentExpression) &&
      expression.argumentExpression.text === "db"
    )
      return true;
    const type = checker.getTypeAtLocation(expression);
    const result =
      !type.isUnion() &&
      Boolean(
        type.getProperty("transaction") &&
          type.getProperty("select") &&
          !type.getProperty("rollback"),
      );
    poolCache.set(expression, result);
    return result;
  };
  const externalAPI = (expression: ts.Expression, seen = new Set<ts.Node>()): boolean => {
    if (seen.has(expression)) return false;
    seen.add(expression);
    if (
      ts.isAsExpression(expression) ||
      ts.isParenthesizedExpression(expression) ||
      ts.isNonNullExpression(expression) ||
      ts.isSatisfiesExpression(expression)
    )
      return externalAPI(expression.expression, seen);
    if (/^(?:(?:globalThis|window)\.)?fetch$|^Bun\.(?:spawn|spawnSync)$/.test(expression.getText()))
      return true;
    if (
      ts.isElementAccessExpression(expression) &&
      ts.isStringLiteral(expression.argumentExpression)
    ) {
      const name = expression.argumentExpression.text;
      if (
        (expression.expression.getText() === "Bun" && /^(spawn|spawnSync)$/.test(name)) ||
        (/^(globalThis|window)$/.test(expression.expression.getText()) && name === "fetch")
      )
        return true;
    }
    return symbols(expression).some(
      (declaration) =>
        (ts.isVariableDeclaration(declaration) || ts.isPropertyAssignment(declaration)) &&
        Boolean(declaration.initializer && externalAPI(declaration.initializer, seen)),
    );
  };
  const violations = new Set<string>();
  const roots: { call: ts.CallExpression; fn: FunctionBody }[] = [];
  for (const file of program.getSourceFiles()) {
    if (!production(relative(root, file.fileName)) || file.isDeclarationFile) continue;
    const visit = (node: ts.Node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "transaction" &&
        node.arguments[0]
      )
        for (const fn of functions(node.arguments[0])) roots.push({ call: node, fn });
      if (
        ts.isCallExpression(node) &&
        node.arguments[1] &&
        (node.expression.getText() === "runSerializableTransaction" ||
          [...symbols(node.expression), ...functions(node.expression)].some(
            (declaration) =>
              ts.isFunctionDeclaration(declaration) &&
              declaration.name?.text === "runSerializableTransaction",
          ))
      )
        for (const fn of functions(node.arguments[1])) roots.push({ call: node, fn });
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  for (const origin of roots) {
    const visited = new Map<FunctionBody, Set<string>>();
    const symbolIDs = new Map<ts.Symbol, number>();
    const symbolID = (symbol: ts.Symbol) => {
      const existing = symbolIDs.get(symbol);
      if (existing !== undefined) return existing;
      const id = symbolIDs.size;
      symbolIDs.set(symbol, id);
      return id;
    };
    const walk = (
      fn: FunctionBody,
      bindings: Map<ts.Symbol, Provenance>,
      chain: string[],
      constants = new Map<ts.Symbol, boolean>(),
    ) => {
      if (!production(path(fn))) return;
      const assignments = new Map<ts.Symbol, ts.Expression[]>();
      // Only prune immutable literal arguments. A reassigned parameter is unknown.
      const mutations = (node: ts.Node) => {
        if (
          ts.isBinaryExpression(node) &&
          node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
          node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
        ) {
          const symbol = checker.getSymbolAtLocation(node.left);
          if (symbol) {
            constants.delete(symbol);
            const values = assignments.get(symbol) ?? [];
            values.push(node.right);
            assignments.set(symbol, values);
          }
        }
        ts.forEachChild(node, mutations);
      };
      constants = new Map(constants);
      mutations(fn.body);
      // Closures depend on captured arguments too, not just their own parameters.
      const key =
        [...bindings]
          .map(([symbol, value]) => `${symbolID(symbol)}:${provenanceKey(value)}`)
          .join(",") +
        "|" +
        [...constants].map(([symbol, value]) => `${symbolID(symbol)}:${value}`).join(",");
      const keys = visited.get(fn) ?? new Set<string>();
      if (keys.has(key)) return;
      // Recursive helpers can manufacture endlessly deeper context objects. Fail closed
      // rather than hanging CI or silently dropping a new pool-bearing context.
      if (keys.size >= 64) {
        violations.add(
          `transaction ${location(origin.call)} has an unbounded recursive call context at ${location(fn)}`,
        );
        return;
      }
      keys.add(key);
      visited.set(fn, keys);
      const provenance = (expression: ts.Expression, seen = new Set<ts.Node>()): Provenance => {
        if (seen.has(expression)) return false;
        seen.add(expression);
        if (
          ts.isAsExpression(expression) ||
          ts.isParenthesizedExpression(expression) ||
          ts.isNonNullExpression(expression) ||
          ts.isSatisfiesExpression(expression)
        )
          return provenance(expression.expression, seen);
        if (ts.isObjectLiteralExpression(expression)) {
          const properties = new Map<string, Provenance>();
          for (const property of expression.properties) {
            if (ts.isSpreadAssignment(property)) {
              const spread = provenance(property.expression, new Set(seen));
              if (spread instanceof Map)
                for (const [key, value] of spread) properties.set(key, value);
            }
            if (ts.isPropertyAssignment(property))
              properties.set(
                property.name.getText().replace(/^["']|["']$/g, ""),
                provenance(property.initializer, new Set(seen)),
              );
            if (ts.isShorthandPropertyAssignment(property))
              properties.set(property.name.text, provenance(property.name, new Set(seen)));
          }
          return properties;
        }
        if (ts.isPropertyAccessExpression(expression)) {
          const owner = provenance(expression.expression, new Set(seen));
          if (owner instanceof Map && owner.has(expression.name.text))
            return owner.get(expression.name.text) ?? false;
        }
        const symbol = checker.getSymbolAtLocation(expression);
        if (
          symbol &&
          assignments.get(symbol)?.some((value) => provenance(value, new Set(seen)) === true)
        )
          return true;
        if (symbol && bindings.has(symbol)) return bindings.get(symbol) ?? false;
        for (const declaration of symbol?.declarations ?? [])
          if (ts.isVariableDeclaration(declaration) && declaration.initializer)
            return provenance(declaration.initializer, seen);
          else if (
            ts.isBindingElement(declaration) &&
            ts.isObjectBindingPattern(declaration.parent)
          ) {
            const property = (declaration.propertyName ?? declaration.name).getText();
            if (property === "db") return true;
            const variable = declaration.parent.parent;
            if (ts.isVariableDeclaration(variable) && variable.initializer) {
              const owner = provenance(variable.initializer, seen);
              if (owner instanceof Map) return owner.get(property) ?? false;
            }
          }
        return poolType(expression);
      };
      const isPool = (expression: ts.Expression) => provenance(expression) === true;
      bindings = new Map(bindings);
      for (const [symbol, values] of assignments)
        if (values.some((value) => isPool(value))) bindings.set(symbol, true);
      const report = (node: ts.Node, reason: string) =>
        violations.add(
          `transaction ${location(origin.call)} reaches ${reason} at ${location(node)} (${chain.join(" → ")})`,
        );
      const constant = (expression: ts.Expression): boolean | undefined => {
        if (expression.kind === ts.SyntaxKind.FalseKeyword) return false;
        if (expression.kind === ts.SyntaxKind.TrueKeyword) return true;
        if (ts.isIdentifier(expression)) {
          const symbol = checker.getSymbolAtLocation(expression);
          return symbol ? constants.get(symbol) : undefined;
        }
        if (ts.isParenthesizedExpression(expression)) return constant(expression.expression);
        if (
          ts.isPrefixUnaryExpression(expression) &&
          expression.operator === ts.SyntaxKind.ExclamationToken
        ) {
          const value = constant(expression.operand);
          return value === undefined ? undefined : !value;
        }
        if (ts.isBinaryExpression(expression)) {
          const left = constant(expression.left);
          const right = constant(expression.right);
          if (expression.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken)
            return left === false || right === false ? false : left === true ? right : undefined;
          if (expression.operatorToken.kind === ts.SyntaxKind.BarBarToken)
            return left === true || right === true ? true : left === false ? right : undefined;
        }
        return undefined;
      };
      const visit = (node: ts.Node) => {
        // A declaration alone does not execute its body. Calls and callback arguments do.
        if (hasBody(node)) return;
        if (ts.isIfStatement(node)) {
          visit(node.expression);
          const value = constant(node.expression);
          if (value !== false) visit(node.thenStatement);
          if (value !== true && node.elseStatement) visit(node.elseStatement);
          return;
        }
        if (ts.isCallExpression(node)) {
          const expression = node.expression;
          const declarations = symbols(expression);
          const targets = functions(expression);
          const external = [...declarations, ...targets].find((declaration) =>
            forbidden(path(declaration)),
          );
          const text = expression.getText();
          if (external) report(node, `external I/O module ${path(external)}`);
          if (
            externalAPI(expression) ||
            declarations.some(
              (declaration) =>
                declaration.getSourceFile().isDeclarationFile &&
                /^(fetch|spawn|spawnSync)$/.test(
                  "name" in declaration
                    ? String((declaration.name as ts.Identifier | undefined)?.text)
                    : "",
                ),
            )
          )
            report(node, `external I/O ${text}`);
          if (
            (ts.isPropertyAccessExpression(expression) ||
              ts.isElementAccessExpression(expression)) &&
            isPool(expression.expression)
          )
            report(node, `outer database pool call ${text}`);
          const signature =
            !targets.length && declarations.some((declaration) => production(path(declaration)))
              ? checker.getResolvedSignature(node)?.declaration
              : undefined;
          if (signature && hasBody(signature) && !targets.includes(signature))
            targets.push(signature);
          for (const target of targets) {
            const next = new Map(bindings);
            const values = new Map(constants);
            target.parameters.forEach((parameter, index) => {
              const symbol = checker.getSymbolAtLocation(parameter.name);
              const argument = node.arguments[index];
              if (symbol && argument) next.set(symbol, provenance(argument));
              const value = argument
                ? constant(argument)
                : parameter.initializer
                  ? constant(parameter.initializer)
                  : undefined;
              if (symbol) {
                if (value === undefined) values.delete(symbol);
                else values.set(symbol, value);
              }
            });
            walk(target, next, [...chain, text], values);
          }
          // Promise/collection callbacks and callbacks passed through local helpers.
          for (const argument of node.arguments)
            for (const callback of functions(argument))
              walk(callback, bindings, [...chain, `${text} callback`], constants);
        }
        ts.forEachChild(node, visit);
      };
      visit(fn.body);
    };
    const bindings = new Map<ts.Symbol, Provenance>();
    const parameter = origin.fn.parameters[0];
    const symbol = parameter && checker.getSymbolAtLocation(parameter.name);
    if (symbol) bindings.set(symbol, false);
    walk(origin.fn, bindings, ["transaction callback"]);
  }
  return [...violations];
}
