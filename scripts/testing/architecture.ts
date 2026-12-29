import { readFile } from "node:fs/promises";
import { builtinModules } from "node:module";
import { dirname, relative, resolve, sep } from "node:path";
import ts from "typescript";

const SK = ts.SyntaxKind;
const root = resolve(import.meta.dir, "../..");
const srcExt = /\.[cm]?tsx?$/;
const testMod = /\.(?:test|spec)\.[cm]?tsx?$/;
const domain = /^packages\/domain\/src\//;
const product = /^(?:apps\/kabiro\/src\/|packages\/[^/]+\/src\/|templates\/starter-app\/src\/)/;
const browserEntry =
  /^(?:apps\/kabiro\/src\/(?:.*\.tsx$|(?:app\/(?:desktop|ui|navigation|realtime)|coding\/ide|planning\/editor|shared)\/|[^/]+\/[^/]+\/(?:contracts|client)\.[cm]?ts$|.*-(?:client|state)\.[cm]?ts$|planning\/knowledge\/(?:state|draft)\.[cm]?ts$|planning\/attachments\/(?:composer|mention-text)\.[cm]?ts$|integrations\/voice\/voice-recorder\.[cm]?ts$)|templates\/starter-app\/src\/(?:.*\.tsx$|base\.ts$))/;
const domainLibs = new Set(["zod", "diff", "node:crypto", "node:path"]);
const nodeLibs = new Set(builtinModules.map((n) => n.replace(/^node:/, "")));
const serverLibsRe =
  /^(?:postgres|drizzle-orm|@opencode\/|@modelcontextprotocol\/(?:server|client)|@napi-rs\/canvas|mammoth|pdfjs-dist|@tanstack\/solid-start\/server(?:-entry)?|@solidjs\/web\/server-functions\/server|@types\/node)(?:\/|$)|^bun$|^(?:better-auth|@better-auth\/[^/]+)(?:$|\/(?!client(?:\.|\/|$)|dist\/client(?:\.|\/|$)))|^@tanstack\/solid-start\/.*\/server(?:\.|\/|$)/;
const serverImpl =
  /^(?:packages\/(?:db|auth|forge)\/|apps\/kabiro\/src\/(?:platform\/(?:secrets|storage|server)\/|server(?:\.|$)|platform\/rpc\/(?:server|procedures(?:-[^/]+)?)(?:\.|$)|[^/]+\/[^/]+\/(?:(?:[^/]*-)?(?:controller|service|store|secrets|openbao|native|integration|hub|routes)|(?:controller|hub)-[^/]+)(?:\.|\/|$))|templates\/starter-app\/src\/(?:(?:services\.server|auth|server|dev|otel)\.[cm]?ts$|db\/))/;
const genTrees = new Map([
  [
    "templates/starter-app/src/routeTree.gen.ts",
    {
      route: /^templates\/starter-app\/src\/routes\/(?:health\.[cm]?ts$|api\/)/,
      start: "templates/starter-app/src/start.ts",
    },
  ],
]);

const toRel = (p: string) => relative(root, resolve(root, p)).split(sep).join("/");
const isServerLib = (n: string) => serverLibsRe.test(n) || nodeLibs.has(n.replace(/^node:/, ""));

type Edge = {
  name: string | undefined;
  line: number;
  typeOnly: boolean;
  target?: string;
  library?: string;
};
type Mod = { edges: Edge[]; serverFn: boolean; esm: string[] };

function isServerFnMod(file: string, sf: ts.SourceFile) {
  if (!/^templates\/starter-app\/src\/server-functions\//.test(file)) return false;
  const factories = new Set<string>();
  for (const s of sf.statements)
    if (
      ts.isImportDeclaration(s) &&
      ts.isStringLiteral(s.moduleSpecifier) &&
      s.moduleSpecifier.text === "@tanstack/solid-start" &&
      !s.importClause?.isTypeOnly &&
      s.importClause?.namedBindings &&
      ts.isNamedImports(s.importClause.namedBindings)
    )
      for (const b of s.importClause.namedBindings.elements)
        if (!b.isTypeOnly && (b.propertyName ?? b.name).text === "createServerFn")
          factories.add(b.name.text);
  const isSf = (e: ts.Expression | undefined, h = false): boolean =>
    Boolean(
      e &&
        ts.isCallExpression(e) &&
        (ts.isIdentifier(e.expression)
          ? factories.has(e.expression.text) && h
          : ts.isPropertyAccessExpression(e.expression) &&
            isSf(e.expression.expression, h || e.expression.name.text === "handler")),
    );
  let fns = 0;
  for (const s of sf.statements) {
    if (ts.isExportDeclaration(s) || ts.isExportAssignment(s)) return false;
    if (!ts.canHaveModifiers(s) || !ts.getModifiers(s)?.some((m) => m.kind === SK.ExportKeyword))
      continue;
    if (!ts.isVariableStatement(s)) return false;
    for (const d of s.declarationList.declarations) {
      if (!isSf(d.initializer)) return false;
      fns++;
    }
  }
  return fns > 0;
}

function parseModule(file: string, source: string): Mod {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const [edges, esm]: [Edge[], string[]] = [[], []];
  const line = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const add = (n: ts.Node, spec: ts.Node | undefined) =>
    edges.push({
      name: spec && ts.isStringLiteralLike(spec) ? spec.text : undefined,
      line: line(n),
      typeOnly:
        ts.isImportTypeNode(n) ||
        (ts.isImportDeclaration(n) && n.importClause?.isTypeOnly === true) ||
        (ts.isExportDeclaration(n) && n.isTypeOnly),
    });
  const visit = (n: ts.Node) => {
    if (
      product.test(file) &&
      ((ts.isImportEqualsDeclaration(n) && ts.isExternalModuleReference(n.moduleReference)) ||
        (ts.isExportAssignment(n) && n.isExportEquals))
    )
      esm.push(`${file}:${line(n)}: CommonJS assignment forbidden in ESM product code`);
    if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier)
      add(n, n.moduleSpecifier);
    else if (ts.isImportEqualsDeclaration(n) && ts.isExternalModuleReference(n.moduleReference))
      add(n, n.moduleReference.expression);
    else if (ts.isImportTypeNode(n))
      add(n, ts.isLiteralTypeNode(n.argument) ? n.argument.literal : undefined);
    else if (
      ts.isCallExpression(n) &&
      (n.expression.kind === SK.ImportKeyword ||
        (ts.isIdentifier(n.expression) && n.expression.text === "require"))
    )
      add(n, n.arguments[0]);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return { edges, serverFn: isServerFnMod(file, sf), esm };
}

function isForbidden(e: Edge, b: "domain" | "browser") {
  const { name, target: local, library } = e;
  if (name === undefined || (name.startsWith("#") && local === undefined)) return true;
  if (local?.startsWith("../") || local?.includes("node_modules/")) return true;
  if (b === "domain")
    return local
      ? !domain.test(local) ||
          testMod.test(local) ||
          (!srcExt.test(local) && /\.[^/]+$/.test(local))
      : !domainLibs.has(name) && !domainLibs.has(library?.split("/")[0] ?? "");
  return (
    (local !== undefined && serverImpl.test(local)) ||
    isServerLib(name) ||
    (library !== undefined && isServerLib(library))
  );
}

if (import.meta.main) {
  const [files, abs, dirs] = [
    new Map<string, string>(),
    new Map<string, string>(),
    new Set<string>(),
  ];
  for (const base of ["packages", "apps/kabiro/src", "scripts", "templates/starter-app/src"])
    for await (const p of new Bun.Glob("**/*.{ts,tsx,mts,cts,json}").scan(resolve(root, base))) {
      if (/(?:^|\/)(?:node_modules|dist)\//.test(p)) continue;
      const [rel, full] = [`${base}/${p}`, resolve(root, `${base}/${p}`)];
      const src = await readFile(full, "utf8");
      files.set(rel, src);
      abs.set(full, src);
      for (let d = dirname(full); d !== dirname(d); d = dirname(d)) dirs.add(d);
    }

  const cfg = ts.readConfigFile(resolve(root, "tsconfig.json"), ts.sys.readFile);
  if (cfg.error) throw new Error(ts.flattenDiagnosticMessageText(cfg.error.messageText, "\n"));
  const co = {
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    module: ts.ModuleKind.ESNext,
    ...ts.parseJsonConfigFileContent(cfg.config, ts.sys, root).options,
    allowImportingTsExtensions: true,
  };
  const host: ts.ModuleResolutionHost = {
    fileExists: (p) => abs.has(resolve(p)) || ts.sys.fileExists(p),
    readFile: (p) => abs.get(resolve(p)) ?? ts.sys.readFile(p),
    directoryExists: (p) => dirs.has(resolve(p)) || ts.sys.directoryExists(p),
    getCurrentDirectory: () => root,
  };
  const cache = ts.createModuleResolutionCache(root, (p) => p, co);
  const pkgImports = (
    JSON.parse(await readFile(resolve(root, "package.json"), "utf8")) as {
      imports?: Record<string, string>;
    }
  ).imports;
  const resolveHash = (name: string) => {
    if (!pkgImports) return undefined;
    let mapped = pkgImports[name];
    if (!mapped)
      for (const [pat, tgt] of Object.entries(pkgImports)) {
        const [pre = "", suf = ""] = pat.split("*");
        if (pat.includes("*") && name.startsWith(pre) && name.endsWith(suf)) {
          mapped = tgt.replace("*", name.slice(pre.length, name.length - suf.length));
          break;
        }
      }
    const cand = mapped ? toRel(resolve(root, mapped)) : undefined;
    return cand && (files.has(cand) || host.fileExists(resolve(root, cand))) ? cand : undefined;
  };

  const graph = new Map<string, Mod>();
  for (const [f, src] of files) {
    if (!srcExt.test(f) || testMod.test(f) || f.includes("node_modules/")) continue;
    const mod = parseModule(f, src);
    for (const e of mod.edges) {
      if (!e.name) continue;
      const res = ts.resolveModuleName(e.name, resolve(root, f), co, host, cache).resolvedModule;
      if (res) {
        const tgt = toRel(res.resolvedFileName);
        if (!res.isExternalLibraryImport || (files.has(tgt) && !tgt.includes("node_modules/")))
          e.target = tgt;
        const inst = tgt.match(/(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)(\/.*)?$/);
        if (inst) e.library = `${inst[1]}${inst[2] ?? ""}`;
      }
      if (e.target === undefined && e.name.startsWith("#")) {
        const tgt = resolveHash(e.name);
        if (tgt !== undefined) e.target = tgt;
      }
      if (e.target === undefined && (e.name.startsWith(".") || e.name.startsWith("/")))
        e.target = toRel(resolve(dirname(resolve(root, f)), e.name));
    }
    graph.set(f, mod);
  }

  const errors = [...graph.values()].flatMap((m) => m.esm);
  const browser = new Set<string>();
  for (const b of ["domain", "browser"] as const) {
    const q = [...graph.keys()]
      .filter((f) => (b === "domain" ? domain.test(f) : browserEntry.test(f)))
      .sort();
    const paths = new Map(q.map((f) => [f, [] as string[]]));
    for (let i = 0; i < q.length; i++) {
      const f = q[i];
      const mod = f ? graph.get(f) : undefined;
      if (!f || !mod) continue;
      if (b === "browser") browser.add(f);
      if (b === "browser" && mod.serverFn) continue;
      const trail = paths.get(f) ?? [];
      for (const e of mod.edges) {
        const loc = `${f}:${e.line}`;
        const chain = [...trail, loc];
        if (
          b === "browser" &&
          e.typeOnly &&
          ((f === "apps/kabiro/src/platform/rpc/client.ts" &&
            (e.target === "apps/kabiro/src/platform/rpc/procedures.ts" ||
              e.target === "apps/kabiro/src/platform/rpc/server.ts")) ||
            (f === "templates/starter-app/src/proxy.ts" && e.name === "node:http"))
        )
          continue;
        if (isForbidden(e, b)) {
          errors.push(
            `${loc}: ${b} boundary rejects ${e.name ?? "dynamic import"}${e.target || e.library ? ` [${e.target ?? e.library}]` : ""}${trail.length ? ` (${chain.join(" -> ")})` : ""}`,
          );
          continue;
        }
        const t = e.target;
        const tree = b === "browser" ? genTrees.get(f) : undefined;
        if (tree && t && (tree.route.test(t) || (e.typeOnly && t === tree.start))) continue;
        if (t && graph.has(t) && !paths.has(t)) {
          paths.set(t, chain);
          q.push(t);
        }
      }
    }
  }

  const state = new Map<string, 1 | 2>();
  const [stack, steps]: [string[], Edge[]] = [[], []];
  const dfs = (f: string) => {
    state.set(f, 1);
    stack.push(f);
    for (const e of graph.get(f)?.edges ?? []) {
      const t = e.target;
      if (
        e.typeOnly ||
        !t ||
        !graph.has(t) ||
        !product.test(f) ||
        !product.test(t) ||
        genTrees.has(f) ||
        genTrees.has(t) ||
        (f.startsWith("packages/db/src/schema/") && t.startsWith("packages/db/src/schema/"))
      )
        continue;
      if (state.get(t) === 1) {
        const s = stack.indexOf(t);
        const chain = stack
          .slice(s)
          .map((p, i) => `${p}:${(i === stack.length - s - 1 ? e : steps[s + i])?.line}`);
        errors.push(`${f}:${e.line}: runtime dependency cycle: ${[...chain, t].join(" -> ")}`);
      } else if (!state.has(t)) {
        steps.push(e);
        dfs(t);
        steps.pop();
      }
    }
    stack.pop();
    state.set(f, 2);
  };
  for (const f of [...graph.keys()].sort()) if (!state.has(f)) dfs(f);

  const owned = [...graph.keys()].filter((f) => product.test(f)).length;
  if (!owned || !browser.size)
    throw new Error("Kabiro architecture check scanned 0 owned or browser modules");
  for (const err of errors) console.error(err);
  console.log(`Kabiro architecture: ${owned} owned modules, ${errors.length} violations`);
  process.exitCode = errors.length ? 1 : 0;
}
