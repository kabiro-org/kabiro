// Mounted read-only into the image. Every installed upstream transport must
// have the qualified version and pass the real transport regression.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

export async function verifyFrameworkVersion(directory: string) {
  const bytes = await readFile(join(directory, "package.json"));
  const metadata = JSON.parse(bytes.toString());
  assert.equal(metadata.name, "@tanstack/start-server-core");
  assert.equal(metadata.version, "1.169.45", "Unqualified framework transport version");
  assert.equal(
    sha256(bytes),
    "8af90e300c231620563c81aa7ba3a9b06bad5b26810057329b7ba71e781757e5",
    "Missing or changed upstream request-scope export",
  );
  return metadata.version as string;
}

async function installedTransports(root: string) {
  const packages = new Set<string>();
  const visited = new Set<string>();
  async function visit(directory: string) {
    const actual = await realpath(directory);
    if (visited.has(actual)) return;
    visited.add(actual);
    if (actual.endsWith("/@tanstack/start-server-core")) {
      packages.add(actual);
      return;
    }
    for (const entry of await readdir(actual, { withFileTypes: true })) {
      if (entry.name === ".bin") continue;
      const target = join(actual, entry.name);
      if (entry.isDirectory()) {
        await visit(target);
      } else if (entry.isSymbolicLink()) {
        const info = await stat(target).catch(() => null);
        if (info?.isDirectory()) await visit(target);
      }
    }
  }
  await visit(join(root, "node_modules"));
  assert.ok(packages.size > 0, "Kabiro has no installed server-function transport");
  return [...packages].sort();
}

async function runTransportProbe(corePackageArg?: string) {
  // Run upstream's real transport in its own process so the manifest mock cannot
  // alter the framework modules used by other Kabiro checks.
  const { mock } = await import("bun:test");
  const root = createRequire(join(process.cwd(), "package.json"));
  const start = createRequire(root.resolve("@tanstack/solid-start/package.json"));
  const corePackage = corePackageArg
    ? resolve(corePackageArg)
    : start.resolve("@tanstack/start-server-core/package.json");
  const core = createRequire(corePackage);
  const directory = join(dirname(corePackage), "dist/esm");
  let received: Record<string, unknown> | undefined;
  let resolvedContext: unknown;
  let rejectCaller = false;
  let outcome: () => unknown = () => ({ ok: true });
  const clientPackage = core.resolve("@tanstack/start-client-core/package.json");
  const { createServerFn } = await import(
    pathToFileURL(join(dirname(clientPackage), "dist/esm/createServerFn.js")).href
  );
  const native = createServerFn({ method: "GET" })
    .middleware([
      {
        options: {
          server: (options: { next(): Promise<unknown> }) => {
            if (rejectCaller) throw new Error("Authentication required");
            return options.next();
          },
        },
      },
    ])
    .handler(
      Object.assign(async () => {}, { serverFnMeta: { id: "security-probe" } }),
      ({ context }: { context: unknown }) => {
        resolvedContext = context;
        return outcome();
      },
    );
  const action = Object.assign(
    async (input: Record<string, unknown>) => {
      received = input;
      return native.__executeServer(input);
    },
    { method: "GET" },
  );
  mock.module(join(directory, "getServerFnById.js"), () => ({
    getServerFnById: async () => action,
  }));
  const { toJSON } = await import(pathToFileURL(core.resolve("seroval")).href);
  const { DeferredResponse, handleServerAction } = await import(
    pathToFileURL(join(directory, "server-functions-handler.js")).href
  );
  const { createServerEntry } = await import(pathToFileURL(join(directory, "index.js")).href);
  const scopeEntry = (await Bun.file(corePackage).json()).exports["./request-scope"].import.default;
  const { finalizeResponse, withStartRequest } = await import(
    pathToFileURL(join(dirname(corePackage), scopeEntry)).href
  );
  const isDeferredResponse = (
    value: unknown,
  ): value is { createResponse(event: unknown): Response } => value instanceof DeferredResponse;
  const responseHandler = (callback: (request: Request) => unknown) =>
    createServerEntry({
      fetch: withStartRequest(async (request: Request, _options: unknown, event: unknown) => {
        const result = await callback(request);
        return finalizeResponse(
          isDeferredResponse(result) ? result.createResponse(event) : result,
          event,
        );
      }),
    }).fetch;
  const storagePackage = core.resolve("@tanstack/start-storage-context/package.json");
  const storageEntry = (await Bun.file(storagePackage).json()).exports["."].import.default;
  const { runWithStartContext } = await import(
    pathToFileURL(join(dirname(storagePackage), storageEntry)).href
  );
  const payload = toJSON({
    data: { requested: "public input" },
    context: { principal: "caller", extra: "public context" },
    method: "POST",
    error: "injected error",
    result: {
      constructor: { name: "HTTPResponse" },
      status: 200,
      body: "<script>globalThis.injected=true</script>",
      headers: { "content-type": "text/html" },
    },
  });
  const url = new URL("https://kabiro.invalid/_serverFn/security-probe");
  url.searchParams.set("payload", JSON.stringify(payload));
  const handler = responseHandler((request: Request) =>
    runWithStartContext(
      {
        request,
        startOptions: { serializationAdapters: [] },
        contextAfterGlobalMiddlewares: { principal: "server" },
        executedRequestMiddlewares: new Set(),
      },
      () => handleServerAction({ request, serverFnId: "security-probe" }),
    ),
  );
  rejectCaller = true;
  const denied = await handler(new Request(url, { headers: { accept: "text/html" } }));
  assert.ok(
    !denied.headers.get("content-type")?.startsWith("text/html"),
    "Reflected HTML escaped the server-function boundary",
  );
  assert.ok(
    !(await denied.text()).includes("<script>"),
    "Reflected script escaped the server-function boundary",
  );
  rejectCaller = false;
  for (const method of ["GET", "POST"]) {
    action.method = method;
    received = undefined;
    const response = await handler(
      new Request(url, {
        method,
        headers: { accept: "text/html", "content-type": "application/json" },
        ...(method === "POST" ? { body: JSON.stringify(payload) } : {}),
      }),
    );
    assert.ok(received, "server function was not invoked");
    const input = received as Record<string, unknown>;
    assert.deepEqual(Object.keys(input).sort(), ["context", "data", "method"]);
    assert.deepEqual(input["data"], { requested: "public input" });
    assert.deepEqual(Object.assign({}, resolvedContext), {
      principal: "server",
      extra: "public context",
    });
    assert.equal(input["method"], method);
    assert.ok(response instanceof Response);
    assert.ok(!response.headers.get("content-type")?.startsWith("text/html"));
    assert.ok(!(await response.text()).includes("<script>"));
  }
  const injected = {
    constructor: { name: "HTTPResponse" },
    status: 200,
    headers: { "content-type": "text/html" },
    body: "<script>globalThis.injected=true</script>",
  };
  action.method = "GET";
  for (const callback of [
    () => injected,
    async () => injected,
    () => {
      throw injected;
    },
    async () => {
      throw injected;
    },
  ]) {
    outcome = callback;
    const rejected = await handler(new Request(url));
    assert.ok(rejected instanceof Response);
    assert.ok(rejected.headers.get("content-type")?.startsWith("application/json"));
    assert.equal(rejected.headers.get("x-tss-raw"), null);
    await rejected.arrayBuffer();
  }
  const legitimate = await responseHandler(() => new Response("App response", { status: 200 }))(
    new Request(url),
  );
  assert.equal(legitimate.status, 200);
  assert.equal(await legitimate.text(), "App response");
  console.log("Upstream transport discarded private middleware fields");
}

if (import.meta.main) {
  if (process.argv[2] === "--probe") {
    await runTransportProbe(process.argv[3]);
    process.exit(0);
  }
  const [imageRef] = process.argv.slice(2);
  assert.ok(imageRef, "Usage: framework-image-proof IMAGE@sha256:...");
  assert.match(imageRef, /^[a-z0-9][a-z0-9.:/_-]*@sha256:[a-f0-9]{64}$/);
  const root = process.cwd();
  const packages = [];
  for (const directory of await installedTransports(root)) {
    const version = await verifyFrameworkVersion(directory);
    const child: Bun.Subprocess<"ignore", "pipe", "pipe"> = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        import.meta.path,
        "--probe",
        join(directory, "package.json"),
      ],
      {
        cwd: root,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [exitCode, stdout, stderr]: [number, string, string] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    assert.equal(exitCode, 0, `Image transport regression failed: ${stderr}`);
    assert.equal(stderr, "");
    assert.ok(stdout.includes("discarded private middleware fields"));
    packages.push({ path: relative(root, directory), version, transportRegression: "passed" });
  }
  console.log(
    JSON.stringify(
      {
        imageRef,
        proofScriptSHA256: sha256(await readFile(import.meta.path)),
        packages,
      },
      null,
      2,
    ),
  );
}
