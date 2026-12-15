import { readFile } from "node:fs/promises";
import { builtinModules } from "node:module";
import { dirname, relative, resolve, sep } from "node:path";
import ts from "typescript";

const root = resolve(import.meta.dir, "../..");
const sourceExt = /\.[cm]?tsx?$/;
const testMod = /\.(?:test|spec)\.[cm]?tsx?$/;
const domain = /^packages\/domain\/src\//;
const product = /^(?:apps\/kabiro\/src\/|packages\/[^/]+\/src\/|templates\/starter-app\/src\/)/;
const browserEntry =
  /^(?:apps\/kabiro\/src\/(?:.*\.tsx$|(?:app\/(?:desktop|ui|navigation)|shared)\/|[^/]+\/[^/]+\/(?:contracts|client)\.[cm]?ts$)|templates\/starter-app\/src\/(?:.*\.tsx$|base\.ts$))/;
const domainLibs = new Set(["zod", "diff", "node:crypto", "node:path"]);
const nodeLibs = new Set(builtinModules.map((n) => n.replace(/^node:/, "")));
const browserServerLibs =
  /^(?:postgres(?:\/|$)|drizzle-orm(?:\/|$)|@(?:ai-sdk|mastra|opencode)\/|@modelcontextprotocol\/(?:server|client)(?:\/|$)|@napi-rs\/canvas(?:\/|$)|mammoth(?:\/|$)|pdfjs-dist(?:\/|$)|@tanstack\/solid-start\/server(?:-entry)?(?:\/|$)|@solidjs\/web\/server-functions\/server(?:\/|$)|bun$)/;
const serverImpl =
  /^(?:packages\/(?:db|auth|forge|runtime-kubernetes)\/|apps\/kabiro\/src\/(?:platform\/(?:secrets|storage|installation|server)\/|(?:server|start-server)(?:\.|$)|platform\/server-functions\/(?:context|entry|endpoint)(?:\.|$)|[^/]+\/[^/]+\/(?:(?:[^/]*-)?(?:controller|service|store|secrets|openbao|native|integration|hub|routes)|(?:controller|hub)-[^/]+)(?:\.|\/|$))|templates\/starter-app\/src\/(?:(?:services\.server|auth|server|dev|otel)\.[cm]?ts$|db\/))/;
const serverRoute = /^apps\/kabiro\/src\/routes\/(?:api|editor|health|hooks|internal|runtime)\//;
const genRouteTree = "apps/kabiro/src/routeTree.gen.ts";
const starterServerRoute = /^templates\/starter-app\/src\/routes\/(?:health\.[cm]?ts$|api\/)/;
const starterGenRouteTree = "templates/starter-app/src/routeTree.gen.ts";

const sourcePath = (p: string, repoRoot = root) =>
  relative(repoRoot, resolve(repoRoot, p)).split(sep).join("/");

type ImportEdge = {
  name: string | undefined;
  line: number;
  typeOnly: boolean;
  reExport: boolean;
  namedReExport: boolean;
  target?: string;
  library?: string;
};
type Module = {
  edges: ImportEdge[];
  serverFunction: boolean;
  forwardingFacade: boolean;
  esmViolations: string[];
};
type Options = {
  root?: string;
  compilerOptions?: ts.CompilerOptions;
  maxSccFeatureCount?: number;
  maxPlatformUpwardImports?: number;
};

function isServerFunctionModule(file: string, syntax: ts.SourceFile) {
  if (
    !file.startsWith("apps/kabiro/src/platform/server-functions/") &&
    !file.startsWith("templates/starter-app/src/server-functions/")
  )
    return false;
  const factories = new Set<string>();
  for (const s of syntax.statements) {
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
  }
  const isServerFn = (expr: ts.Expression | undefined, handler = false): boolean => {
    if (!expr || !ts.isCallExpression(expr)) return false;
    if (ts.isIdentifier(expr.expression)) return factories.has(expr.expression.text) && handler;
    return (
      ts.isPropertyAccessExpression(expr.expression) &&
      isServerFn(expr.expression.expression, handler || expr.expression.name.text === "handler")
    );
  };
  let fns = 0;
  for (const s of syntax.statements) {
    if (ts.isExportDeclaration(s) || ts.isExportAssignment(s)) return false;
    if (
      !ts.canHaveModifiers(s) ||
      !ts.getModifiers(s)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
    )
      continue;
    if (!ts.isVariableStatement(s)) return false;
    for (const d of s.declarationList.declarations) {
      if (!isServerFn(d.initializer)) return false;
      fns++;
    }
  }
  return fns > 0;
}

function parseModule(file: string, source: string): Module {
  const syntax = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const edges: ImportEdge[] = [];
  const esmViolations: string[] = [];
  const forwarded = new Set<string>();
  for (const s of syntax.statements)
    if (
      ts.isExportDeclaration(s) &&
      !s.moduleSpecifier &&
      s.exportClause &&
      ts.isNamedExports(s.exportClause)
    )
      for (const el of s.exportClause.elements) forwarded.add((el.propertyName ?? el.name).text);
  const forwardingFacade =
    syntax.statements.some(ts.isExportDeclaration) &&
    syntax.statements.every(
      (s) =>
        ts.isImportDeclaration(s) ||
        ts.isExportDeclaration(s) ||
        ts.isInterfaceDeclaration(s) ||
        ts.isTypeAliasDeclaration(s) ||
        ts.isEmptyStatement(s),
    );
  const lineOf = (n: ts.Node) => syntax.getLineAndCharacterOfPosition(n.getStart(syntax)).line + 1;
  const inspect = (node: ts.Node, spec: ts.Node | undefined) => {
    const clause = ts.isImportDeclaration(node) ? node.importClause : undefined;
    const b = clause?.namedBindings;
    const nsFwd = b && ts.isNamespaceImport(b) && forwarded.has(b.name.text);
    const impFwd =
      nsFwd ||
      (clause?.name && forwarded.has(clause.name.text)) ||
      (b && ts.isNamedImports(b) && b.elements.some((el) => forwarded.has(el.name.text)));
    edges.push({
      name: spec && ts.isStringLiteralLike(spec) ? spec.text : undefined,
      line: lineOf(node),
      reExport: ts.isExportDeclaration(node) || Boolean(impFwd),
      namedReExport:
        (ts.isExportDeclaration(node) &&
          node.exportClause !== undefined &&
          ts.isNamedExports(node.exportClause)) ||
        Boolean(impFwd && !nsFwd),
      typeOnly:
        ts.isImportTypeNode(node) ||
        (ts.isImportDeclaration(node) && node.importClause?.isTypeOnly === true) ||
        (ts.isExportDeclaration(node) && node.isTypeOnly),
    });
  };
  const visit = (node: ts.Node) => {
    if (
      product.test(file) &&
      ((ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) ||
        (ts.isExportAssignment(node) && node.isExportEquals))
    )
      esmViolations.push(
        `${file}:${lineOf(node)}: Kabiro ESM product code rejects TypeScript CommonJS assignments. Use ESM imports/exports.`,
      );
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier) inspect(node, node.moduleSpecifier);
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference)
    )
      inspect(node, node.moduleReference.expression);
    else if (ts.isImportTypeNode(node))
      inspect(node, ts.isLiteralTypeNode(node.argument) ? node.argument.literal : undefined);
    else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))
    )
      inspect(node, node.arguments[0]);
    ts.forEachChild(node, visit);
  };
  visit(syntax);
  return {
    edges,
    serverFunction: isServerFunctionModule(file, syntax),
    forwardingFacade,
    esmViolations,
  };
}

const isServerLib = (name: string) =>
  browserServerLibs.test(name) ||
  nodeLibs.has(name.replace(/^node:/, "")) ||
  /^@types\/node(?:\/|$)/.test(name) ||
  /^(?:better-auth|@better-auth\/[^/]+)(?:$|\/(?!client(?:\.|\/|$)|dist\/client(?:\.|\/|$)))/.test(
    name,
  ) ||
  /^@tanstack\/solid-start\/.*\/server(?:\.|\/|$)/.test(name);

function isForbidden(edge: ImportEdge, boundary: string) {
  const { name, target: local, library } = edge;
  if (name === undefined || (name.startsWith("#") && local === undefined)) return true;
  if (local?.startsWith("../") || local?.includes("node_modules/")) return true;
  if (boundary === "domain")
    return local
      ? !domain.test(local) ||
          testMod.test(local) ||
          (!sourceExt.test(local) && /\.[^/]+$/.test(local))
      : !domainLibs.has(name) && !domainLibs.has(library?.split("/")[0] ?? "");
  return (
    (local !== undefined && serverImpl.test(local)) ||
    isServerLib(name) ||
    (library !== undefined && isServerLib(library))
  );
}

const nonFeatureTopDirs = new Set(["routes", "shared"]);
const wiringOwners = new Set(["platform/server", "app/bootstrap", "app/desktop", "app/styles"]);
function featureOwner(file: string) {
  const m = /^apps\/kabiro\/src\/([^/]+)\/([^/]+)\//.exec(file);
  if (!m?.[1] || !m[2] || nonFeatureTopDirs.has(m[1])) return undefined;
  const owner = `${m[1]}/${m[2]}`;
  return wiringOwners.has(owner) ? undefined : owner;
}
const fnCompositionOwners = new Set([
  "apps/kabiro/src/platform/server-functions/context.ts",
  "apps/kabiro/src/platform/server-functions/entry.ts",
  "apps/kabiro/src/platform/server-functions/endpoint.ts",
]);
const canonicalRole = /^(?:api|client|[^/]+-(?:api|client))$/;
const canonicalAPI = (file: string, mod: Module | undefined) => {
  const name = /^apps\/kabiro\/src\/[^/]+\/[^/]+\/([^/]+)\.[cm]?ts$/.exec(file)?.[1];
  return (
    name !== undefined &&
    canonicalRole.test(name) &&
    (name === "api" || name === "client" || mod?.forwardingFacade === true)
  );
};
const publicRole = /^(?:authority|contracts|service|[^/]+-(?:contracts?|service))$/;
const contractRole = /^(?:contracts|[^/]+-contracts?)$/;
const commandContractEntries = new Set([
  "apps/kabiro/src/platform/access/commands.ts",
  "apps/kabiro/src/agents/agent/commands.ts",
  "apps/kabiro/src/integrations/mcp/commands.ts",
  "apps/kabiro/src/agents/orchestrator/commands.ts",
  "apps/kabiro/src/agents/skills/commands.ts",
]);
const featureContract = (file: string) =>
  contractRole.test(file.slice(file.lastIndexOf("/") + 1).replace(/\.[cm]?ts$/, "")) ||
  commandContractEntries.has(file) ||
  file === "apps/kabiro/src/agents/agent/turn-record.ts" ||
  file === "apps/kabiro/src/coding/runtime/types.ts";

const publicFeatureEntries = new Set([
  "platform/access/runtime",
  "platform/access/workspace",
  "platform/setup/execution-gate",
  "platform/installation/maintenance",
  "platform/usage/compute",
  "planning/projects/creation",
  "planning/knowledge/code-read",
  "planning/knowledge/forge-source",
  "planning/knowledge/edit",
  "integrations/monitoring/instructions",
  "planning/technical-design/diagrams",
  "agents/models/native",
  "agents/models/resolver",
  "agents/models/execution-policy",
  "platform/usage/record-mastra",
  "platform/usage/record-opencode",
  "agents/agent/turn-record",
  "coding/runtime/types",
  "planning/attachments/composer",
  "planning/attachments/mention-text",
  "agents/models/probe-result",
  "integrations/library-covers/catalog",
  "platform/secrets/openbao",
  "platform/storage/objects",
  "platform/server-functions/result",
  "platform/server-functions/shared-reads",
  "app/ui/icon-glyphs",
  "app/ui/theme",
  "app/ui/wait-elapsed",
]);

function featureEntry(file: string, mod: Module | undefined) {
  if (mod?.serverFunction) return true;
  const p = file.replace(/^apps\/kabiro\/src\//, "").replace(/\.[cm]?tsx?$/, "");
  const parts = p.split("/");
  const name = parts.length > 2 ? parts.slice(2).join("/") : p;
  return (
    (file.endsWith(".tsx") && !name.includes("/")) ||
    canonicalAPI(file, mod) ||
    publicRole.test(name) ||
    commandContractEntries.has(file) ||
    publicFeatureEntries.has(p)
  );
}

function featureViolations(graph: ReadonlyMap<string, Module>) {
  const errors: string[] = [];
  const owners = [
    ...new Set([...graph.keys()].map(featureOwner).filter((o) => o !== undefined)),
  ].sort();
  for (const owner of owners) {
    const queue = [...graph.keys()]
      .filter(
        (f) =>
          featureOwner(f) === owner && !graph.get(f)?.serverFunction && !fnCompositionOwners.has(f),
      )
      .sort();
    const paths = new Map(queue.map((f) => [f, [] as string[]]));
    for (let i = 0; i < queue.length; i++) {
      const file = queue[i];
      if (!file) continue;
      const trail = paths.get(file) ?? [];
      const mod = graph.get(file);
      const [ownEntry, ownContract, isCanonical] = [
        featureEntry(file, mod),
        featureContract(file),
        canonicalAPI(file, mod),
      ];
      for (const edge of mod?.edges ?? []) {
        const loc = `${file}:${edge.line}`;
        const chain = [...trail, loc];
        if (edge.name === undefined) {
          errors.push(
            `${loc}: Kabiro feature boundary requires a literal module path to check its owner.`,
          );
          continue;
        }
        if (isCanonical && edge.reExport && !edge.namedReExport) {
          errors.push(
            `${loc}: Kabiro feature boundary rejects ${edge.name} [${edge.target ?? edge.library ?? edge.name}]. A canonical API/client must select named exports, not expose a wildcard or namespace barrel.`,
          );
          continue;
        }
        const target = edge.target;
        if (!target || (!/\.[cm]?[jt]sx?$/.test(target) && /\.[^/]+$/.test(target))) continue;
        const targetOwner = featureOwner(target);
        const pubTarget = featureEntry(target, graph.get(target));
        const privateCross = targetOwner && targetOwner !== owner && !pubTarget;
        const implContract = ownContract && targetOwner && !featureContract(target);
        const privateExpose =
          targetOwner === owner &&
          ownEntry &&
          !pubTarget &&
          (ownContract || (edge.reExport && !(isCanonical && edge.namedReExport)));
        if (privateCross || privateExpose || implContract) {
          errors.push(
            `${loc}: Kabiro feature boundary rejects ${edge.name} [${target}]. ` +
              (privateExpose || implContract
                ? "Use a canonical API/client for named operations; public contracts must be independent of private implementations."
                : `Feature ${owner} must use ${targetOwner}'s public API, authority or contract, not its private implementation.`) +
              (trail.length ? ` Import chain: ${chain.join(" -> ")}.` : ""),
          );
          continue;
        }
        if (!targetOwner && graph.has(target) && !paths.has(target)) {
          paths.set(target, chain);
          queue.push(target);
        }
      }
    }
  }
  return errors;
}

const genCycleMods = new Set([genRouteTree, starterGenRouteTree]);
const isCycleEdge = (from: string, to: string) =>
  product.test(from) &&
  product.test(to) &&
  !genCycleMods.has(from) &&
  !genCycleMods.has(to) &&
  !(from.startsWith("packages/db/src/schema/") && to.startsWith("packages/db/src/schema/"));

function runtimeCycles(graph: ReadonlyMap<string, Module>) {
  const errors: string[] = [];
  const state = new Map<string, "active" | "done">();
  const stack: string[] = [];
  const steps: ImportEdge[] = [];
  const visit = (file: string) => {
    state.set(file, "active");
    stack.push(file);
    for (const edge of graph.get(file)?.edges ?? []) {
      const target = edge.target;
      if (edge.typeOnly || !target || !graph.has(target) || !isCycleEdge(file, target)) continue;
      if (state.get(target) === "active") {
        const start = stack.indexOf(target);
        const chain = stack
          .slice(start)
          .map(
            (p, idx) =>
              `${p}:${(idx === stack.length - start - 1 ? edge : steps[start + idx])?.line}`,
          );
        errors.push(
          `${file}:${edge.line}: Kabiro runtime dependency cycle: ${[...chain, target].join(" -> ")}. Move shared runtime helpers to their owner or use \`import type\` for type-only edges.`,
        );
      } else if (!state.has(target)) {
        steps.push(edge);
        visit(target);
        steps.pop();
      }
    }
    stack.pop();
    state.set(file, "done");
  };
  for (const file of [...graph.keys()].sort()) if (!state.has(file)) visit(file);
  return errors;
}

function tarjanSCCs(edges: ReadonlyMap<string, ReadonlySet<string>>): string[][] {
  const nodes = new Set<string>(edges.keys());
  for (const ts of edges.values()) for (const t of ts) nodes.add(t);
  let nextIdx = 0;
  const idx = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const sccs: string[][] = [];
  const connect = (node: string) => {
    idx.set(node, nextIdx);
    low.set(node, nextIdx++);
    stack.push(node);
    onStack.add(node);
    for (const n of [...(edges.get(node) ?? [])].sort()) {
      if (!idx.has(n)) {
        connect(n);
        low.set(node, Math.min(low.get(node) ?? 0, low.get(n) ?? 0));
      } else if (onStack.has(n)) low.set(node, Math.min(low.get(node) ?? 0, idx.get(n) ?? 0));
    }
    if (low.get(node) === idx.get(node)) {
      const comp: string[] = [];
      for (;;) {
        const m = stack.pop();
        if (!m) break;
        onStack.delete(m);
        comp.push(m);
        if (m === node) break;
      }
      if (comp.length > 1) sccs.push(comp.sort());
    }
  };
  for (const n of [...nodes].sort()) if (!idx.has(n)) connect(n);
  return sccs;
}

const productDomain = /^(?:planning|coding|agents|integrations)\//;

function featureDirectoryCycles(graph: ReadonlyMap<string, Module>, maxScc = 0, maxUpward = 0) {
  const edges = new Map<string, Set<string>>();
  const upward: string[] = [];
  for (const [file, mod] of graph) {
    const from = featureOwner(file);
    if (!from || from === "platform/server-functions") continue;
    for (const edge of mod.edges) {
      const to = edge.target ? featureOwner(edge.target) : undefined;
      if (edge.typeOnly || !to || to === from || to === "platform/server-functions") continue;
      const set = edges.get(from) ?? new Set<string>();
      set.add(to);
      edges.set(from, set);
      if (from.startsWith("platform/") && productDomain.test(to))
        upward.push(`${file}:${edge.line} -> ${edge.target} (${from} -> ${to})`);
    }
  }
  const reported = new Set<string>();
  const errors: string[] = [];
  for (const [a, targets] of edges)
    for (const b of targets) {
      if (!edges.get(b)?.has(a)) continue;
      const pair = a < b ? `${a} <-> ${b}` : `${b} <-> ${a}`;
      if (!reported.has(pair)) {
        reported.add(pair);
        errors.push(
          `Kabiro feature-directory runtime cycle forbidden: ${pair}. Break the bidirectional runtime dependency with a port/interface or move shared contracts to #domain.`,
        );
      }
    }
  const sccs = tarjanSCCs(edges);
  const sccFeatureCount = sccs.reduce((sum, c) => sum + c.length, 0);
  if (sccFeatureCount > maxScc)
    errors.push(
      `Kabiro feature-directory SCC ratchet exceeded (${sccFeatureCount} > ${maxScc} features in cycles): ${sccs.map((c) => `[${c.join(", ")}]`).join("; ")}.`,
    );
  if (upward.length > maxUpward)
    errors.push(
      `Kabiro platform/ -> product upward runtime import ratchet exceeded (${upward.length} > ${maxUpward}): ${upward.join("; ")}.`,
    );
  return { errors, sccs, sccFeatureCount, platformUpwardImports: upward.length };
}

function resolveHashImport(
  name: string,
  pkgImports: Record<string, string> | undefined,
  repoRoot: string,
  files: ReadonlyMap<string, string>,
  host: ts.ModuleResolutionHost,
) {
  if (!pkgImports) return undefined;
  let mapped = pkgImports[name];
  if (!mapped)
    for (const [pattern, target] of Object.entries(pkgImports)) {
      if (!pattern.includes("*")) continue;
      const [prefix = "", suffix = ""] = pattern.split("*");
      if (name.startsWith(prefix) && name.endsWith(suffix)) {
        mapped = target.replace("*", name.slice(prefix.length, name.length - suffix.length));
        break;
      }
    }
  if (!mapped) return undefined;
  const candidate = sourcePath(resolve(repoRoot, mapped), repoRoot);
  return files.has(candidate) || host.fileExists(resolve(repoRoot, candidate))
    ? candidate
    : undefined;
}

export function analyzeArchitecture(sources: ReadonlyMap<string, string>, options: Options = {}) {
  const repoRoot = resolve(options.root ?? root);
  const files = new Map([...sources].map(([p, s]) => [sourcePath(p, repoRoot), s]));
  const absFiles = new Map([...files].map(([p, s]) => [resolve(repoRoot, p), s]));
  const dirs = new Set<string>();
  for (const f of absFiles.keys())
    for (let d = dirname(f); d !== dirname(d); d = dirname(d)) dirs.add(d);
  const host: ts.ModuleResolutionHost = {
    fileExists: (p) => absFiles.has(resolve(p)) || ts.sys.fileExists(p),
    readFile: (p) => absFiles.get(resolve(p)) ?? ts.sys.readFile(p),
    directoryExists: (p) => dirs.has(resolve(p)) || ts.sys.directoryExists(p),
    getCurrentDirectory: () => repoRoot,
  };
  const compilerOptions = {
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    module: ts.ModuleKind.ESNext,
    ...options.compilerOptions,
    allowImportingTsExtensions: options.compilerOptions?.allowImportingTsExtensions ?? true,
  };
  const cache = ts.createModuleResolutionCache(repoRoot, (p) => p, compilerOptions);
  const rootPkgRaw = host.readFile(resolve(repoRoot, "package.json"));
  const pkgImports = rootPkgRaw
    ? (JSON.parse(rootPkgRaw) as { imports?: Record<string, string> }).imports
    : undefined;

  const graph = new Map<string, Module>();
  for (const [file, source] of files) {
    if (!sourceExt.test(file) || testMod.test(file) || file.includes("node_modules/")) continue;
    const mod = parseModule(file, source);
    for (const edge of mod.edges) {
      if (!edge.name) continue;
      const resolved = ts.resolveModuleName(
        edge.name,
        resolve(repoRoot, file),
        compilerOptions,
        host,
        cache,
      ).resolvedModule;
      if (resolved) {
        const target = sourcePath(resolved.resolvedFileName, repoRoot);
        if (
          !resolved.isExternalLibraryImport ||
          (files.has(target) && !target.includes("node_modules/"))
        )
          edge.target = target;
        const inst = target.match(/(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)(\/.*)?$/);
        if (inst) edge.library = `${inst[1]}${inst[2] ?? ""}`;
      }
      if (edge.target === undefined && edge.name.startsWith("#")) {
        const target = resolveHashImport(edge.name, pkgImports, repoRoot, files, host);
        if (target !== undefined) edge.target = target;
      }
      if (edge.target === undefined && (edge.name.startsWith(".") || edge.name.startsWith("/")))
        edge.target = sourcePath(resolve(dirname(resolve(repoRoot, file)), edge.name), repoRoot);
    }
    graph.set(file, mod);
  }

  const errors = [...graph.values()].flatMap((m) => m.esmViolations);
  const browserModules = new Set<string>();
  for (const boundary of ["domain", "browser"]) {
    const queue = [...graph.keys()]
      .filter((f) =>
        boundary === "domain"
          ? domain.test(f)
          : browserEntry.test(f) || (/-client\.[cm]?ts$/.test(f) && canonicalAPI(f, graph.get(f))),
      )
      .sort();
    const paths = new Map(queue.map((f) => [f, [] as string[]]));
    for (let i = 0; i < queue.length; i++) {
      const file = queue[i];
      const mod = file ? graph.get(file) : undefined;
      if (!file || !mod) continue;
      if (boundary === "browser") browserModules.add(file);
      if (boundary === "browser" && mod.serverFunction) continue;
      const trail = paths.get(file) ?? [];
      for (const edge of mod.edges) {
        const loc = `${file}:${edge.line}`;
        const chain = [...trail, loc];
        if (
          boundary === "browser" &&
          file === "templates/starter-app/src/proxy.ts" &&
          edge.typeOnly &&
          edge.name === "node:http"
        )
          continue;
        if (isForbidden(edge, boundary)) {
          errors.push(
            `${loc}: Kabiro ${boundary} boundary ${
              edge.name === undefined
                ? "requires a literal module path"
                : `rejects ${edge.name}${edge.target || edge.library ? ` [${edge.target ?? edge.library}]` : ""}`
            }. Use a domain contract${boundary === "browser" ? " or authenticated server function" : " and a feature adapter"}.` +
              (trail.length ? ` Import chain: ${chain.join(" -> ")}.` : ""),
          );
          continue;
        }
        const t = edge.target;
        if (
          boundary === "browser" &&
          t &&
          ((file === genRouteTree &&
            (serverRoute.test(t) || (edge.typeOnly && t === "apps/kabiro/src/start.ts"))) ||
            (file === starterGenRouteTree &&
              (starterServerRoute.test(t) ||
                (edge.typeOnly && t === "templates/starter-app/src/start.ts"))))
        )
          continue;
        if (t && graph.has(t) && !paths.has(t)) {
          paths.set(t, chain);
          queue.push(t);
        }
      }
    }
  }
  const dirCycles = featureDirectoryCycles(
    graph,
    options.maxSccFeatureCount,
    options.maxPlatformUpwardImports,
  );
  return {
    violations: [
      ...errors,
      ...featureViolations(graph),
      ...runtimeCycles(graph),
      ...dirCycles.errors,
    ],
    browserModules: [...browserModules].sort(),
    ownedModules: [...graph.keys()].filter((f) => product.test(f)).length,
    sccs: dirCycles.sccs,
    sccFeatureCount: dirCycles.sccFeatureCount,
    platformUpwardImports: dirCycles.platformUpwardImports,
  };
}

export const architectureViolations = (path: string, source: string) =>
  analyzeArchitecture(new Map([[path, source]])).violations;

if (import.meta.main) {
  const sources = new Map<string, string>();
  for (const base of ["packages", "apps/kabiro/src", "scripts", "templates/starter-app/src"])
    for await (const p of new Bun.Glob("**/*.{ts,tsx,mts,cts,json}").scan(resolve(root, base))) {
      if (/(?:^|\/)(?:node_modules|dist)\//.test(p)) continue;
      sources.set(`${base}/${p}`, await readFile(resolve(root, `${base}/${p}`), "utf8"));
    }
  const config = ts.readConfigFile(resolve(root, "tsconfig.json"), ts.sys.readFile);
  if (config.error)
    throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, "\n"));
  const result = analyzeArchitecture(sources, {
    compilerOptions: ts.parseJsonConfigFileContent(config.config, ts.sys, root).options,
  });
  if (result.ownedModules === 0 || result.browserModules.length === 0)
    throw new Error("Kabiro architecture check scanned 0 owned or browser modules");
  for (const e of publicFeatureEntries)
    if (![".ts", ".tsx", ".mts", ".cts"].some((ext) => sources.has(`apps/kabiro/src/${e}${ext}`)))
      result.violations.push(`stale publicFeatureEntries entry in architecture.ts: ${e}`);
  for (const e of commandContractEntries)
    if (!sources.has(e))
      result.violations.push(`stale commandContractEntries entry in architecture.ts: ${e}`);
  for (const err of result.violations) console.error(err);
  console.log(
    `Kabiro architecture: ${result.ownedModules} owned modules, ${result.violations.length} violations`,
  );
  process.exitCode = result.violations.length ? 1 : 0;
}
