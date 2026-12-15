import { describe, expect, test } from "bun:test";
import * as h from "../../scripts/testing/hygiene";

type Rule = (file: string, source: string) => string[];
type Bad = readonly [src: string, want: number | string, file?: string];
type Good = string | readonly [src: string, file: string];
type Spec = readonly [
  name: string,
  rule: Rule,
  file: string,
  bad: readonly Bad[],
  good: readonly Good[],
];

const specs: readonly Spec[] = [
  [
    "test contracts",
    h.findTestContractViolations,
    "apps/kabiro/src/demo/demo.test.ts",
    [
      [
        `const db = (q: string) => q.${"includes"}('SELECT * FROM kabiro.tickets');`,
        "raw-SQL-string mock DB",
      ],
      [
        `const llm = (prompt: string) => prompt.${"includes"}("summarize") ? "ok" : "no";`,
        "prompt-substring mock LLM",
      ],
      [
        `const css = ${"readFileSync"}("apps/kabiro/src/app/styles/style.${"css"}", "utf8");`,
        "static CSS/TSX source-file grep",
      ],
    ],
    [`expect(formatTitle("hello")).toBe("Hello");`],
  ],
  [
    "freshWriteMiddleware",
    h.findFreshWriteAuthViolations,
    "apps/kabiro/src/platform/server-functions/models.ts",
    [
      [
        `export const saveModelConnection = createServerFn({ method: "POST" }).middleware([writeMiddleware]).handler(async ({ data }) => data);`,
        1,
      ],
    ],
    [
      `export const saveModelConnection = createServerFn({ method: "POST" }).middleware([freshWriteMiddleware]).handler(async ({ data }) => data);`,
    ],
  ],
  [
    "browser gateway root exec privilege drop",
    h.findBrowserGatewayRootExecViolations,
    "services/runtime-connector/internal/browser/desktop_driver.go",
    [
      [
        `package browser\nfunc runUnsafe() {\n\tcmd := exec.Command("/bin/sh", "-c", "id")\n\t_ = cmd.Run()\n}\n`,
        1,
      ],
      [
        `package browser\nfunc (r *desktopX11Recorder) Start(ctx context.Context) error {\n\tgrab := exec.CommandContext(ctx, "/usr/bin/ffmpeg")\n\tencode := exec.CommandContext(ctx, "/usr/local/bin/kabiro-recording-encoder")\n\t_ = prepareNativeBrowserProcess(grab)\n\treturn encode.Start()\n}\n`,
        1,
        "services/runtime-connector/internal/browser/desktop_recording.go",
      ],
    ],
    [
      `package browser\nfunc runSafe() {\n\tcmd := exec.Command("/bin/sh", "-c", "id")\n\tprepareNativeBrowserProcess(cmd)\n\t_ = cmd.Run()\n}\n`,
      `package browser\nfunc runSafeDesktop() {\n\tcmd := exec.CommandContext(ctx, bin, args...)\n\tprepareDesktopProcess(cmd)\n\t_ = cmd.Run()\n}\n`,
      [
        `package browser\nfunc (r *desktopX11Recorder) Start(ctx context.Context) error {\n\tgrab := exec.CommandContext(ctx, "/usr/bin/ffmpeg")\n\t_ = prepareNativeBrowserProcess(grab)\n\tencode := exec.CommandContext(ctx, "/usr/local/bin/kabiro-recording-encoder")\n\t_ = prepareNativeBrowserProcess(encode)\n\treturn encode.Start()\n}\n`,
        "services/runtime-connector/internal/browser/desktop_recording.go",
      ],
    ],
  ],
  [
    "suppressions (@ts-ignore / biome-ignore)",
    h.findSuppressionViolations,
    "apps/kabiro/src/demo/a.ts",
    [
      [`// @ts-ignore\nconst x = 1;`, 1],
      [`// biome-ignore lint/a11y/useKeyWithClickEvents\nconst x = 1;`, 1],
    ],
    [`// biome-ignore lint/a11y/useKeyWithClickEvents: delegated to button\nconst x = 1;`],
  ],
  [
    "Go privilege hardening",
    h.findGoPrivilegeHardeningViolations,
    "services/runtime-connector/internal/gitops/x.go",
    [
      [`if err := unix.Prctl(unix.PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0); err != nil { return err }`, 1],
      [`cmd.SysProcAttr.Credential = &syscall.Credential{Uid: 1000, Gid: 1000}`, 1],
    ],
    [
      `if _, _, errno := syscall.AllThreadsSyscall6(unix.SYS_PRCTL, unix.PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0, 0); errno != 0 { return errno }`,
      `cmd.SysProcAttr.Credential = &syscall.Credential{Uid: 1000, Gid: 1000, Groups: []uint32{}}`,
    ],
  ],
  [
    "Go runtime.NumCPU ban",
    h.findGoNumCPUViolations,
    "services/runtime-connector/internal/browser/browser_recording.go",
    [
      [
        `package browser\nimport "runtime"\nfunc n() int { return runtime.NumCPU() }`,
        "runtime.NumCPU() is forbidden under services/runtime-connector/",
      ],
    ],
    [
      `package browser\n// Never call runtime.NumCPU()\nfunc n() int { return parseCgroupCPUThreads("/sys/fs/cgroup/cpu.max") }`,
      `package browser\nfunc n() int { return recordingEncoderThreads() }`,
      [
        `package main\nimport "runtime"\nfunc n() int { return runtime.NumCPU() }`,
        "services/other/main.go",
      ],
    ],
  ],
  [
    "Solid 2 <Errored> accessor",
    h.findSolidErroredAccessorViolations,
    "apps/kabiro/src/app/ui/feedback.tsx",
    [
      [
        `export function B() { return <Errored fallback={(cause) => <p>{isChunkLoadError(cause) ? "a" : plainErrorFor(cause)}</p>}><div /></Errored>; }`,
        2,
      ],
      [
        `export function B() { return <Errored fallback={(err) => (<div><p>{err.message}</p><p>{String(err)}</p><p>{err}</p><p>{\`boom: \${err}\`}</p><p>{err instanceof Error ? "e" : "u"}</p><ErrorView error={err} /></div>)}><div /></Errored>; }`,
        6,
      ],
    ],
    [
      `export function B() { return <Errored fallback={(cause) => <p>{isChunkLoadError(cause()) ? "a" : plainErrorFor(cause())}</p>}><div /></Errored>; }`,
      `export function Helper(props: { cause?: () => unknown }) { return <p>{String(props.cause?.())}</p>; }\nexport function B() { return <Errored fallback={(error) => { createChangeEffect(error, (e) => console.error(e)); const fmt = (error: Error) => error.message; return <><Helper cause={error} /><span>{fmt(new Error(String(error())))}</span></>; }}><div /></Errored>; }`,
    ],
  ],
  [
    "unbounded request.formData/json",
    h.findUnboundedFormDataViolations,
    "apps/kabiro/src/integrations/voice/routes.ts",
    [
      [`const form = await request.formData();`, 1],
      [`const body = await request.json();`, 1],
    ],
    [
      `const form = await boundedRequest.formData();\nconst body = await readBoundedJSON(request, { maxBytes: 16384 });`,
    ],
  ],
  [
    "constant-time runtimeModelToken compare",
    h.findUnsafeTokenCompareViolations,
    "apps/kabiro/src/agents/models/relay.ts",
    [
      [
        `const token = runtimeModelToken(secret, id, gen);\nconst ok = request.headers.get("authorization") === \`Bearer \${token}\`;`,
        1,
      ],
    ],
    [
      `const token = runtimeModelToken(secret, id, gen);\nconst ok = timingSafeEqual(Buffer.from(auth), Buffer.from(token));`,
    ],
  ],
  [
    "64-bit advisory lock",
    h.findAdvisoryLock32BitViolations,
    "apps/kabiro/src/demo/controller.ts",
    [[`await sql\`SELECT pg_advisory_xact_lock(hashtext(\${key}))\`;`, 1]],
    [`await sql\`SELECT pg_advisory_xact_lock(hashtextextended(\${key}, 0))\`;`],
  ],
  [
    "lifecycle timer sprawl",
    h.findLifecycleTimerSprawlViolations,
    "apps/kabiro/src/platform/server/lifecycle.ts",
    [[Array.from({ length: 7 }, (_, i) => `jobs.every("f${i}", fn, 5000);`).join("\n"), 1]],
    [Array.from({ length: 4 }, () => `jobs.lane(5000, [], true);`).join("\n")],
  ],
  [
    "blob store inside DB transaction",
    h.findBlobStoreInTransactionViolations,
    "apps/kabiro/src/demo/store.ts",
    [
      [
        `await sql.begin(async (tx) => { const ref = await storeTextBlob("notes", body); return ref; });`,
        1,
      ],
      [`await database.client.begin(async (tx) => { await storeJsonBlob("a", x); });`, 1],
    ],
    [
      `const ref = await storeTextBlob("notes", body);\nawait database.client.begin(async (tx) => { return ref; });`,
    ],
  ],
  [
    "duplicate bounded command guard",
    h.findDuplicateBoundedCommandViolations,
    "apps/kabiro/src/demo/service.ts",
    [
      [
        `const payload = JSON.stringify(raw);\nif (new TextEncoder().encode(payload).byteLength > 16_000) throw new Error("too large");`,
        1,
      ],
      [
        `let body: string;\ntry {\n  body = JSON.stringify(input);\n} catch {\n  throw new Error("bad");\n}\nif (new TextEncoder().encode(body).byteLength > 32_768) throw new Error("big");`,
        1,
        "apps/kabiro/src/demo/controller.ts",
      ],
    ],
    [
      [
        `const serialized = JSON.stringify(raw);\nif (new TextEncoder().encode(serialized).byteLength > maxBytes) throw err;`,
        "apps/kabiro/src/shared/command-error.ts",
      ],
      [
        `const bytes = new TextEncoder().encode(document.body).byteLength;`,
        "apps/kabiro/src/planning/knowledge/page-operations.ts",
      ],
    ],
  ],
  [
    "Dockerfile @sha256 pinning",
    h.findUnpinnedDockerfileFromViolations,
    "deploy/runtime-host/Dockerfile",
    [[`FROM docker.io/library/alpine:3.23 AS base\nFROM base AS final\n`, 1]],
    [
      `FROM docker.io/library/alpine:3.23@sha256:${"a".repeat(64)} AS base\nFROM --platform=$BUILDPLATFORM base AS build\nFROM $BASE_IMAGE AS dynamic\nFROM scratch AS minimal`,
    ],
  ],
  [
    "unmemoized Solid createEffect",
    h.findUnmemoizedSolidEffectViolations,
    "apps/kabiro/src/demo/panel.tsx",
    [
      [`createEffect(() => [a(), b()], ([x, y]) => { run(x, y); });`, "createChangeEffect"],
      [
        `createEffect(() => [props.projectID, props.active] as const, ([id]) => { run(id); });`,
        "createChangeEffect",
      ],
      [
        `createEffect(() => ({ id: id(), open: open() }), ({ id }) => { run(id); });`,
        "createChangeEffect",
      ],
      [
        `createEffect(() => { if (!ready()) return null; return [a(), b()]; }, (v) => { run(v); });`,
        "createChangeEffect",
      ],
      [
        `createEffect(() => props.projectID, (id) => { reset(id); });`,
        "createChangeEffect(() => props.projectID",
      ],
      [
        `createEffect(() => props.selected?.id, () => { reset(); });`,
        "createChangeEffect(() => props.selected?.id",
      ],
    ],
    [
      `createEffect(() => props.current.ticket.id, (id, prev) => { if (id !== prev) reset(id); });\ncreateEffect(() => undefined, () => { mount(); });\ncreateEffect(() => true, () => { attach(); });\ncreateEffect(selectedKey, (k) => { load(k); });\ncreateEffect(() => count(), (n) => { log(n); });\ncreateEffect(() => props.active && !props.locked, (r) => { if (r) focus(); });\ncreateChangeEffect(() => [a(), b()] as const, ([x]) => { run(x); });\ncreateChangeEffect(() => props.projectID, (id) => { reset(id); });`,
    ],
  ],
  [
    "createLiveQuery staleCacheKey",
    h.findMissingStaleCacheKeyViolations,
    "apps/kabiro/src/demo/settings.tsx",
    [
      [
        `const q1 = createLiveQuery({ scope: () => props.id, readSource: () => null, fetch: load, fallbackError: "err" });\nconst q2 = createLiveQuery<SystemData>({ scope: () => props.id, readSource: () => null, fetch: load, fallbackError: "err" });`,
        2,
      ],
    ],
    [
      `const q1 = createLiveQuery<SystemData>({ scope: () => props.id, readSource: () => null, fetch: load, fallbackError: "err", staleCacheKey: (id) => \`sys:\${id}\` });\nconst q2 = createLiveQuery({ scope: () => props.id, readSource: () => null, fetch: load, fallbackError: "err", staleCacheKey: () => undefined });\nconst q3 = createLiveQuery({ scope, readSource, fetch, fallbackError: "e", staleCacheKey });\nconst q4 = createLiveQuery({ scope, readSource, fetch, fallbackError: "e", staleCacheKey(s) { return s; } });`,
    ],
  ],
  [
    "object-keyed <Show keyed>",
    h.findObjectKeyedShowViolations,
    "apps/kabiro/src/demo/view.tsx",
    [
      [
        `export function V() { return <><Show when={model.epicProposals()[id()]} keyed>{() => <div />}</Show><Show keyed when={draft()}>{() => <div />}</Show><Show when={activeProposal()} keyed>{() => <div />}</Show><Show when={props.snapshot()} keyed>{() => <div />}</Show><Show when={detail()} keyed>{() => <div />}</Show><Show when={item()} keyed>{() => <div />}</Show><Show when={view()} keyed>{() => <div />}</Show><Show when={selected()} keyed>{() => <div />}</Show></>; }`,
        8,
      ],
    ],
    [
      `export function V() { return <><Show when={selectedProjectID()} keyed>{() => <div />}</Show><Show when={draftId()} keyed>{() => <div />}</Show><Show when={mountedKey()} keyed>{() => <div />}</Show><Show when={proposalSlug()} keyed>{() => <div />}</Show><Show when={state().selectedID} keyed>{() => <div />}</Show><Show when={workspaceView()} keyed>{() => <div />}</Show><Show when={\`\${a()}:\${b()}\`} keyed>{() => <div />}</Show><Show when={typeof x() === "string" ? x() : undefined} keyed>{() => <div />}</Show><Show when={draft()}>{() => <div />}</Show><Show when={draft()} keyed={false}>{() => <div />}</Show></>; }`,
    ],
  ],
  [
    "raw server-function read in createEffect",
    h.findRawServerCallReadInEffectViolations,
    "apps/kabiro/src/demo/panel.tsx",
    [
      [
        `createEffect(() => props.id, (id) => { void serverCall(getTicketDetail({ data: [id] })); void serverCall(listProjectDeployTargets({ data: [id] })); });`,
        2,
      ],
      [
        `import { getTicketDetail, listProjects } from "../../platform/server-functions/planning";\ncreateEffect(() => props.id, (id) => { void getTicketDetail({ data: [id] }); void listProjects({ data: [] }); });`,
        2,
      ],
      [
        `import { useServerFn } from "@tanstack/solid-start";\nimport { getSession } from "./server-functions/session.ts";\nconst readSession = useServerFn(getSession);\ncreateChangeEffect(() => props.id, () => { void readSession(); });`,
        "direct server-function read readSession(...)",
        "templates/starter-app/src/web.tsx",
      ],
    ],
    [
      `import { getTicketDetail, saveDesktopState } from "../../platform/server-functions/planning";\nconst q = createLiveQuery({ scope: () => props.id, readSource: () => null, fetch: (id) => serverCall(getTicketDetail({ data: [id] })), fallbackError: "e", staleCacheKey: (id) => id });\nconst data = createMemo(() => getTicketDetail({ data: [props.id] }));\nasync function onRefresh() { return serverCall(getTicketDetail({ data: [props.id] })); }\ncreateEffect(draft, (v) => { void serverCall(saveDesktopState({ data: [v] })); void saveDesktopState({ data: [v] }); });`,
      [
        `createEffect(id, (v) => { void serverCall(getTicketDetail({ data: [v] })); });`,
        "apps/kabiro/src/demo/reads.ts",
      ],
    ],
  ],
  [
    "one-shot createEffect",
    h.findOneShotSolidEffectViolations,
    "apps/kabiro/src/demo/panel.tsx",
    [
      [`createEffect(() => undefined, () => { mount(); });`, "onSettled"],
      [
        `createEffect(() => null, () => { a(); });\ncreateEffect(() => true, () => { b(); });\ncreateEffect(() => 0, () => { c(); });\ncreateEffect(() => {}, () => { d(); });\ncreateEffect(() => { return undefined; }, () => { e(); });`,
        5,
      ],
    ],
    [
      `createEffect(() => count(), (n) => { log(n); });\ncreateEffect(selectedKey, (k) => { load(k); });\nonSettled(() => { mount(); return () => unmount(); });`,
    ],
  ],
  [
    "Solid 1.x JSX directives & classList",
    h.findSolidLegacyApiViolations,
    "apps/kabiro/src/demo/view.tsx",
    [
      [
        `export function V() { return <div classList={{ active: true }} use:tip={1} on:click={fn} attr:title="t" bool:hidden={true} />; }`,
        5,
      ],
    ],
    [
      `import { createEffect, Errored, Loading, onSettled, Show } from "solid-js";\nexport function V() { return <button type="button" class="btn" data-state="open" onClick={() => {}}><Custom classList={{ a: true }} /></button>; }`,
    ],
  ],
  [
    "Solid props destructuring",
    h.findSolidPropsDestructuringViolations,
    "apps/kabiro/src/demo/view.tsx",
    [
      [
        `export function Panel({ title, count }: { title: string; count: number }) { return <div>{title}: {count}</div>; }`,
        "props destructuring in Solid JSX component Panel",
      ],
      [
        `const Badge = ({ label }: { label: string }) => <span>{label}</span>;\nexport default function ({ open }: { open: boolean }) { return <Show when={open}><div /></Show>; }\nexport const Route = createFileRoute("/")({ errorComponent: ({ error }) => <p>{String(error)}</p> });`,
        3,
      ],
    ],
    [
      `export function Panel(props: { title: string }) { return <div>{props.title}</div>; }\nfunction formatUser({ first, last }: { first: string; last: string }) { return \`\${first} \${last}\`; }\nfunction BuildConfig({ id }: { id: string }) { return { id }; }\nexport const Route = createFileRoute("/")({ loader: ({ params }) => load(params.id), beforeLoad: ({ context }) => context });\nexport function Host() { return <Toolbar render={({ selectedText, dismiss }) => <button onClick={dismiss}>{selectedText}</button>} />; }`,
    ],
  ],
  [
    "server function .validator()",
    h.findServerFunctionValidatorViolations,
    "apps/kabiro/src/platform/server-functions/demo.ts",
    [
      [
        `import { createServerFn } from "@tanstack/solid-start";\nexport const run = createServerFn({ method: "POST" }).middleware([writeMiddleware]).handler(async () => 1);`,
        "must declare .validator(...)",
      ],
      [
        `import { createServerFn } from "@tanstack/solid-start";\nexport const a = createServerFn({ method: "POST" }).validator((args) => args).handler(async () => 1);\nexport const b = createServerFn({ method: "POST" }).validator((args: unknown) => args as string).handler(async () => 1);\nexport const c = createServerFn({ method: "POST" }).validator((input) => { return input; }).handler(async () => 1);`,
        3,
      ],
    ],
    [
      [
        `import { createMiddleware, createServerFn } from "@tanstack/solid-start";\nexport const sessionMiddleware = createMiddleware({ type: "function" }).server(({ next }) => next());\nexport const getSession = createServerFn({ method: "POST" }).validator(emptyInputSchema).handler(async () => null);\nexport const saveItem = createServerFn({ method: "POST" }).validator((args) => schema.parse(args)).handler(async ({ data }) => data);`,
        "templates/starter-app/src/server-functions/session.ts",
      ],
    ],
  ],
  [
    "raw fetch('/_server/...')",
    h.findRawServerEndpointFetchViolations,
    "apps/kabiro/src/app/ui/view.tsx",
    [
      [
        `await fetch("/_server/data/getBootstrap", { method: "POST" });\nawait window.fetch(\`/_server/\${id}\`);\nawait globalThis.fetch(\`\${origin}/_server/data/\${id}\`);\nawait fetch(new URL("/_server/fn", location.origin));`,
        4,
      ],
    ],
    [
      [
        `await fetch("/api/auth/sign-out", { method: "POST" });\nif (url.pathname.startsWith("/_server/")) return handle(request);`,
        "templates/starter-app/src/server.ts",
      ],
    ],
  ],
  [
    "client while-loop polling",
    h.findClientPollingLoopViolations,
    "apps/kabiro/src/demo/panel.tsx",
    [
      [
        `async function poll(id: string) { while (running()) { const v = await serverCall(getStatus({ data: [id] })); setV(v); } }`,
        "serverCall()",
      ],
      [
        `async function poll() { while (Date.now() < deadline) { const r = await fetch("/api/health"); if (r.ok) break; } }`,
        "fetch()",
      ],
      [
        `async function poll() { do { await serverCall(getTicket({ data: ["1"] })); } while (dirty); }`,
        "serverCall()",
      ],
    ],
    [
      `async function stream(url: string) { const res = await fetch(url); const reader = res.body!.getReader(); while (true) { const { done, value } = await reader.read(); if (done) break; handle(value); } }\nasync function drain() { while (queue.length > 0) { await processNext(queue.shift()); } }`,
    ],
  ],
  [
    "unused kabiroProcess.start()",
    h.findUnusedProcStartViolations,
    "test/integration/demo.test.ts",
    [
      [
        `const proc = await kabiroProcess();\nawait proc.start();\nconst db = proc.connect();`,
        "unused kabiroProcess proc.start()",
      ],
      [
        `await withOwnedResource(kabiroProcess, async (owned) => { await owned.start(); const db = owned.connect(); });`,
        "unused kabiroProcess owned.start()",
      ],
    ],
    [
      `const proc = await kabiroProcess();\nawait proc.start();\nconst res = await fetch(\`\${proc.base}/health\`);\nconst ctrl = createController(proc.connect());\nawait ctrl.start("id");`,
    ],
  ],
  [
    "agents/studio main-preview secret isolation",
    h.findStudioMainPreviewSecretViolations,
    "apps/kabiro/src/agents/studio/controller.ts",
    [
      [
        `for (const entry of [envs.development, envs["main-preview"]]) { read(entry); }`,
        'reading "main-preview" staging environment secrets',
      ],
      [
        `const staging = envs['main-preview'];`,
        1,
        "apps/kabiro/src/agents/studio/agent-workspace-exec.ts",
      ],
    ],
    [
      `const entry = envs.development;\nif (entry?.secretKey) await environmentSecrets.read(entry.secretKey);`,
      [
        `const staging = envs["main-preview"];`,
        "apps/kabiro/src/coding/environments/controller.ts",
      ],
    ],
  ],
  [
    "sandboxed CSP img-src beacon",
    h.findSandboxedCspImgBeaconViolations,
    "apps/kabiro/src/agents/studio/agent-detail-helpers.ts",
    [
      [
        `export const SANDBOX_CSP_META = "<meta http-equiv=\\"Content-Security-Policy\\" content=\\"default-src 'none'; img-src data: blob: https:; connect-src 'none';\\">";`,
        "must not allow external img-src",
      ],
      [
        `const csp = ["default-src 'none'", "img-src data: *", "connect-src 'none'"].join("; ");`,
        1,
      ],
    ],
    [
      `export const A = "default-src 'none'; img-src data: blob:; connect-src 'none';";`,
      `const csp = "default-src 'self'; img-src 'self' data: https:; connect-src 'self';";`,
    ],
  ],
  [
    "controller module-level mutable Set/Map",
    h.findControllerModuleMutableCollectionViolations,
    "apps/kabiro/src/coding/delivery/controller.ts",
    [
      [
        `const activeDeliveryProjects = new Set<string>();\nexport function createDeliveryController() { return {}; }`,
        'module-level mutable Set "activeDeliveryProjects"',
      ],
      [
        `const cache = new Map<string, number>();\nexport function createController() { return cache; }`,
        'module-level mutable Map "cache"',
      ],
      [
        `const s1 = new Set(["a"]);\nlet s2 = new Set(["active"]);\nexport function createController() { s1.add("b"); return s2; }`,
        2,
      ],
    ],
    [
      `const EDITABLE_STATES = new Set(["active", "starting"]);\nexport function createController() { const running = new Map<string, Promise<void>>(); const dirty = new Set<string>(); return { has: (s: string) => EDITABLE_STATES.has(s), running, dirty }; }`,
      [`const active = new Set<string>();`, "apps/kabiro/src/coding/delivery/state.ts"],
    ],
  ],
  [
    "Stage-2 & compatibility shims",
    h.findStage2CompatibilityShimViolations,
    "apps/kabiro/src/planning/inbox/service.ts",
    [
      [
        `// Stage 2: callers can migrate directly.\n// Thin Stage-2 compatibility export.\n// TODO(stage2-remove): Optional legacy fields.\n/** Stage 2: no-op compatibility export. */`,
        4,
      ],
      [
        `// no-op compatibility helper for legacy callers\n/* compatibility shim kept for migration */`,
        2,
      ],
      [
        `export function invalidateInboxCache(_c: object | undefined): void {}\nexport const clearLegacyCache = (_id: string) => {};`,
        2,
      ],
    ],
    [
      `// Keep inbox reads scoped.\nexport function loadInbox(userID: string) { return userID; }\nconst onClose = () => {};\nexport const label = "Stage 2 rollout guide";`,
    ],
  ],
  [
    "dead governance artifacts",
    h.findDeadGovernanceArtifactViolations,
    "packages/db/src/schema/runtime.ts",
    [
      [
        `export type TurnMeta = { codingModelRequestEpoch?: number | null };`,
        'deleted fake-governance/dead artifact "codingModelRequestEpoch"',
        "packages/db/src/schema/coding.ts",
      ],
      [
        `export type BrowserMeta = { cleanupIntendedAt?: string | null };\nindex("browser_session_cleanup_intended_idx").on(table.updatedAt);`,
        2,
      ],
      [
        `index("learning_proposal_decision_id_idx").on(table.decisionId);`,
        'deleted fake-governance/dead artifact "learning_proposal_decision_id_idx"',
        "packages/db/src/schema/learning.ts",
      ],
    ],
    [
      `export type BrowserMeta = { closedAt?: string | null };\nindex("browser_session_turn_id_idx").on(table.turnId);`,
    ],
  ],
];

describe("Kabiro hygiene checks", () => {
  test.each(specs)("%s", (_name, rule, defaultFile, bad, good) => {
    for (const [src, want, file = defaultFile] of bad) {
      const v = rule(file, src);
      if (typeof want === "number") expect(v).toHaveLength(want);
      else {
        expect(v).toHaveLength(1);
        expect(v[0]).toContain(want);
      }
    }
    for (const item of good) {
      const [src, file] = typeof item === "string" ? [item, defaultFile] : item;
      expect(rule(file, src)).toEqual([]);
    }
  });

  test("raw HTML form controls and controlled onInput checks", () => {
    expect(h.hasRawTextInputElement(`<input type="search" placeholder="Filter" />`)).toBe(true);
    expect(
      h.hasRawTextInputElement(
        `<input type="file" /><input type="checkbox" /><input type="hidden" />`,
      ),
    ).toBe(false);
    expect(h.hasRawTextInputElement(`<Input type="search" placeholder="Filter" />`)).toBe(false);
    expect(h.hasRawSelectElement(`<select value="a"></select>`)).toBe(true);
    expect(h.hasRawSelectElement(`<ChoiceSelect />`)).toBe(false);
    expect(h.hasRawTextareaElement(`<textarea rows={3} />`)).toBe(true);
    expect(h.hasRawTextareaElement(`<Textarea />`)).toBe(false);
    expect(
      h.hasControlledInputOnInput(
        `<Input value={x()} onInput={(e) => setX(e.currentTarget.value)} />`,
      ),
    ).toBe(true);
    expect(
      h.hasControlledInputOnInput(
        `<Textarea value={x()} onInput={(e) => setX(e.currentTarget.value)} />`,
      ),
    ).toBe(true);
    expect(h.hasControlledInputOnInput(`<Input value={x()} onValueChange={setX} />`)).toBe(false);
  });
});
