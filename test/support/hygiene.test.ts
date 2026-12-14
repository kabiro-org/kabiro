import { describe, expect, test } from "bun:test";
import * as h from "../../scripts/testing/hygiene";

type Rule = (file: string, source: string) => string[];
type Expected = number | null | string | { single: string };
type Row = readonly [name: string, source: string, expected: Expected, file?: string];

const cases: Array<{ name: string; run: () => void }> = [];

function check(rule: Rule, defaultFile: string, rows: readonly Row[]) {
  for (const [name, source, expected, file = defaultFile] of rows) {
    cases.push({
      name,
      run() {
        const violations = rule(file, source);
        if (typeof expected === "number") expect(violations).toHaveLength(expected);
        else if (expected === null) expect(violations).toEqual([]);
        else if (typeof expected === "string")
          expect(violations.some((v) => v.includes(expected))).toBe(true);
        else {
          expect(violations).toHaveLength(1);
          expect(violations[0]).toContain(expected.single);
        }
      },
    });
  }
}

function checkBool(
  fn: (source: string) => boolean,
  rows: readonly (readonly [string, string, boolean])[],
) {
  for (const [name, source, expected] of rows) {
    cases.push({ name, run: () => expect(fn(source)).toBe(expected) });
  }
}

function accessorBag(kind: string, decl: string, count: number, type = "string", close = "}") {
  const fields = Array.from({ length: count }, (_, i) => `  s${i}: ${kind}<${type}>;`);
  return `import type { ${kind} } from "solid-js";\n${decl} {\n${fields.join("\n")}\n${close}\n`;
}

check(h.findSignalPropBagViolations, "apps/kabiro/src/demo/view.tsx", [
  [
    "rejects interface with >15 Accessor props",
    accessorBag("Accessor", "interface GiantProps", 16),
    "exceeds 15 Accessor props (16)",
  ],
  [
    "rejects interface with >15 SourceAccessor props",
    accessorBag("SourceAccessor", "interface GiantSourceProps", 16),
    "exceeds 15 Accessor props (16)",
  ],
  [
    "rejects type alias literal with >15 Accessor props",
    accessorBag("Accessor", "type GiantBag =", 17, "number", "};"),
    "exceeds 15 Accessor props (17)",
  ],
  [
    "allows interface with 15 Accessor props",
    accessorBag("Accessor", "interface OkProps", 15),
    null,
  ],
  [
    "flags signal prop bags using () => T getters to evade Accessor<T> cap",
    `export interface BigBag {\n  ${[
      ...Array.from({ length: 10 }, (_, i) => `a${i}: Accessor<string>;`),
      ...Array.from({ length: 6 }, (_, i) => `b${i}: () => number;`),
      "action: () => void;",
      "save: () => Promise<void>;",
    ].join("\n  ")}\n}`,
    1,
    "apps/kabiro/src/demo/bag.ts",
  ],
]);

check(h.findTestContractViolations, "apps/kabiro/src/demo/demo.test.ts", [
  [
    "rejects raw-SQL-string mock DB",
    `const db = (q: string) => q.${"includes"}('SELECT * FROM kabiro.tickets');`,
    "raw-SQL-string mock DB",
  ],
  [
    "rejects prompt-substring mock LLM",
    `const llm = (prompt: string) => prompt.${"includes"}("summarize") ? "ok" : "no";`,
    "prompt-substring mock LLM",
  ],
  [
    "rejects static CSS source-file grep test",
    `const css = ${"readFileSync"}("apps/kabiro/src/app/styles/style.${"css"}", "utf8");`,
    "static CSS/TSX source-file grep",
  ],
  ["allows real behavior test", `expect(formatTitle("hello")).toBe("Hello");`, null],
]);

checkBool(h.hasRawTextInputElement, [
  ["flags raw text/search <input> elements", `<input type="search" placeholder="Filter" />`, true],
  [
    "allows file/checkbox/hidden <input> elements",
    `<input type="file" /><input type="checkbox" /><input type="hidden" />`,
    false,
  ],
  ["allows Kabiro wrapped <Input>", `<Input type="search" placeholder="Filter" />`, false],
]);

for (const [name, source, select, textarea] of [
  ["flags raw <select>", `<select value="a"></select>`, true, false],
  ["flags raw <textarea>", `<textarea rows={3} />`, false, true],
  ["allows wrapped ChoiceSelect and Textarea", `<ChoiceSelect /><Textarea />`, false, false],
] as const) {
  cases.push({
    name,
    run() {
      expect(h.hasRawSelectElement(source)).toBe(select);
      expect(h.hasRawTextareaElement(source)).toBe(textarea);
    },
  });
}

checkBool(h.hasControlledInputOnInput, [
  [
    "flags <Input> with onInput instead of onValueChange",
    `<Input value={x()} onInput={(e) => setX(e.currentTarget.value)} />`,
    true,
  ],
  [
    "flags <Textarea> with onInput instead of onValueChange",
    `<Textarea value={x()} onInput={(e) => setX(e.currentTarget.value)} />`,
    true,
  ],
  ["allows <Input> with onValueChange", `<Input value={x()} onValueChange={setX} />`, false],
]);

check(h.findFreshWriteAuthViolations, "apps/kabiro/src/platform/server-functions/models.ts", [
  [
    "flags sensitive server function using writeMiddleware instead of freshWriteMiddleware",
    `export const saveModelConnection = createServerFn({ method: "POST" }).middleware([writeMiddleware]).handler(async ({ data }) => data);`,
    1,
  ],
  [
    "allows sensitive server function using freshWriteMiddleware",
    `export const saveModelConnection = createServerFn({ method: "POST" }).middleware([freshWriteMiddleware]).handler(async ({ data }) => data);`,
    0,
  ],
]);

check(
  h.findBrowserGatewayRootExecViolations,
  "services/runtime-connector/internal/browser/desktop_driver.go",
  [
    [
      "flags browser gateway exec.Command without privilege drop",
      `package browser\nfunc runUnsafe() {\n\tcmd := exec.Command("/bin/sh", "-c", "id")\n\t_ = cmd.Run()\n}\n`,
      1,
    ],
    [
      "allows browser gateway exec.Command with prepareNativeBrowserProcess",
      `package browser\nfunc runSafe() {\n\tcmd := exec.Command("/bin/sh", "-c", "id")\n\tprepareNativeBrowserProcess(cmd)\n\t_ = cmd.Run()\n}\n`,
      0,
    ],
    [
      "allows browser gateway exec.Command with prepareDesktopProcess",
      `package browser\nfunc runSafeDesktop() {\n\tcmd := exec.CommandContext(ctx, bin, args...)\n\tprepareDesktopProcess(cmd)\n\t_ = cmd.Run()\n}\n`,
      0,
    ],
    [
      "flags desktopX11Recorder exec.Command without privilege drop",
      `package browser\nfunc (r *desktopX11Recorder) Start(ctx context.Context) error {\n\tgrab := exec.CommandContext(ctx, "/usr/bin/ffmpeg")\n\tencode := exec.CommandContext(ctx, "/usr/local/bin/kabiro-recording-encoder")\n\t_ = prepareNativeBrowserProcess(grab)\n\treturn encode.Start()\n}\n`,
      1,
      "services/runtime-connector/internal/browser/desktop_recording.go",
    ],
    [
      "allows desktopX11Recorder when every exec.Command drops privileges",
      `package browser\nfunc (r *desktopX11Recorder) Start(ctx context.Context) error {\n\tgrab := exec.CommandContext(ctx, "/usr/bin/ffmpeg")\n\t_ = prepareNativeBrowserProcess(grab)\n\tencode := exec.CommandContext(ctx, "/usr/local/bin/kabiro-recording-encoder")\n\t_ = prepareNativeBrowserProcess(encode)\n\treturn encode.Start()\n}\n`,
      0,
      "services/runtime-connector/internal/browser/desktop_recording.go",
    ],
  ],
);

check(h.findEmptyCatchViolations, "apps/kabiro/src/demo/a.ts", [
  ["flags empty catch block without rationale comment", `try { work(); } catch {}`, 1],
  [
    "allows catch block with explicit rationale comment",
    `try { work(); } catch {\n  // Socket may already be closed.\n}`,
    0,
  ],
  ["ignores catch inside string literal", `const s = "try{}catch{}";`, 0],
]);

check(h.findSuppressionViolations, "apps/kabiro/src/demo/a.ts", [
  ["flags @ts-ignore comment", `// @ts-ignore\nconst x = 1;`, 1],
  [
    "flags biome-ignore without reason",
    `// biome-ignore lint/a11y/useKeyWithClickEvents\nconst x = 1;`,
    1,
  ],
  [
    "allows biome-ignore with explicit reason",
    `// biome-ignore lint/a11y/useKeyWithClickEvents: delegated to button\nconst x = 1;`,
    0,
  ],
]);

check(h.findGoPrivilegeHardeningViolations, "services/runtime-connector/internal/gitops/x.go", [
  [
    "flags thread-local unix.Prctl(PR_SET_NO_NEW_PRIVS)",
    `if err := unix.Prctl(unix.PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0); err != nil { return err }`,
    1,
  ],
  [
    "allows AllThreadsSyscall6 PR_SET_NO_NEW_PRIVS",
    `if _, _, errno := syscall.AllThreadsSyscall6(unix.SYS_PRCTL, unix.PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0, 0); errno != 0 { return errno }`,
    0,
  ],
  [
    "flags syscall.Credential omitting Groups",
    `cmd.SysProcAttr.Credential = &syscall.Credential{Uid: 1000, Gid: 1000}`,
    1,
  ],
  [
    "allows syscall.Credential with explicit empty Groups",
    `cmd.SysProcAttr.Credential = &syscall.Credential{Uid: 1000, Gid: 1000, Groups: []uint32{}}`,
    0,
  ],
]);

check(h.findSolidErroredAccessorViolations, "apps/kabiro/src/app/ui/feedback.tsx", [
  [
    "flags Solid 2 <Errored> fallback passing accessor directly to isChunkLoadError/plainErrorFor",
    `export function B() { return <Errored fallback={(cause) => <p>{isChunkLoadError(cause) ? "a" : plainErrorFor(cause)}</p>}><div /></Errored>; }`,
    2,
  ],
  [
    "flags Solid 2 <Errored> fallback using err.message, String(err), JSX child, template, instanceof, or non-accessor prop",
    [
      `export function B() {`,
      `  return (`,
      `    <Errored fallback={(err) => (`,
      `      <div>`,
      `        <p>{err.message}</p>`,
      `        <p>{String(err)}</p>`,
      `        <p>{err}</p>`,
      `        <p>{\`boom: \${err}\`}</p>`,
      `        <p>{err instanceof Error ? "e" : "u"}</p>`,
      `        <ErrorView error={err} />`,
      `      </div>`,
      `    )}><div /></Errored>`,
      `  );`,
      `}`,
    ].join("\n"),
    6,
  ],
  [
    "allows Solid 2 <Errored> fallback unwrapping cause()",
    `export function B() { return <Errored fallback={(cause) => <p>{isChunkLoadError(cause()) ? "a" : plainErrorFor(cause())}</p>}><div /></Errored>; }`,
    0,
  ],
  [
    "allows Solid 2 <Errored> fallback forwarding accessor to same-file accessor-typed prop, reactive consumer, or shadowed param",
    [
      `export function Helper(props: { cause?: () => unknown }) { return <p>{String(props.cause?.())}</p>; }`,
      `export function B() {`,
      `  return (`,
      `    <Errored fallback={(error) => {`,
      `      createChangeEffect(error, (e) => console.error(e));`,
      `      const fmt = (error: Error) => error.message;`,
      `      return <><Helper cause={error} /><span>{fmt(new Error(String(error())))}</span></>;`,
      `    }}><div /></Errored>`,
      `  );`,
      `}`,
    ].join("\n"),
    0,
  ],
]);

check(h.findUnboundedFormDataViolations, "apps/kabiro/src/integrations/voice/routes.ts", [
  ["flags direct request.formData()", `const form = await request.formData();`, 1],
  ["flags direct request.json()", `const body = await request.json();`, 1],
  [
    "allows boundedRequest.formData() and readBoundedJSON()",
    `const form = await boundedRequest.formData();\nconst body = await readBoundedJSON(request, { maxBytes: 16384 });`,
    0,
  ],
]);

check(h.findUnsafeTokenCompareViolations, "apps/kabiro/src/agents/models/relay.ts", [
  [
    "flags non-constant-time runtimeModelToken comparison",
    `const token = runtimeModelToken(secret, id, gen);\nconst ok = request.headers.get("authorization") === \`Bearer \${token}\`;`,
    1,
  ],
  [
    "allows timingSafeEqual runtimeModelToken comparison",
    `const token = runtimeModelToken(secret, id, gen);\nconst ok = timingSafeEqual(Buffer.from(auth), Buffer.from(token));`,
    0,
  ],
]);

check(h.findAdvisoryLock32BitViolations, "apps/kabiro/src/demo/controller.ts", [
  [
    "flags 32-bit hashtext() advisory lock",
    `await sql\`SELECT pg_advisory_xact_lock(hashtext(\${key}))\`;`,
    1,
  ],
  [
    "allows 64-bit hashtextextended(key, 0) advisory lock",
    `await sql\`SELECT pg_advisory_xact_lock(hashtextextended(\${key}, 0))\`;`,
    0,
  ],
]);

check(h.findOversizedClassAttributeViolations, "apps/kabiro/src/demo/view.tsx", [
  [
    "flags oversized inline JSX class attribute (>1400 chars)",
    `export function V() { return <div class="${"a ".repeat(750)}" />; }`,
    1,
  ],
  [
    "allows bounded inline JSX class attribute",
    `export function V() { return <div class="flex items-center gap-2" />; }`,
    0,
  ],
]);

check(h.findLifecycleTimerSprawlViolations, "apps/kabiro/src/platform/server/lifecycle.ts", [
  [
    "flags lifecycle timer sprawl (>6 timers)",
    Array.from({ length: 7 }, (_, i) => `jobs.every("f${i}", fn, 5000);`).join("\n"),
    1,
  ],
  [
    "allows consolidated lifecycle lanes (<=6 timers)",
    Array.from({ length: 4 }, () => `jobs.lane(5000, [], true);`).join("\n"),
    0,
  ],
]);

check(h.findBlobStoreInTransactionViolations, "apps/kabiro/src/demo/store.ts", [
  [
    "flags storeTextBlob inside sql.begin transaction callback",
    `await sql.begin(async (tx) => { const ref = await storeTextBlob("notes", body); return ref; });`,
    1,
  ],
  [
    "flags storeJsonBlob inside database.client.begin",
    `await database.client.begin(async (tx) => { await storeJsonBlob("a", x); });`,
    1,
  ],
  [
    "allows blob upload before opening database.client.begin",
    `const ref = await storeTextBlob("notes", body);\nawait database.client.begin(async (tx) => { return ref; });`,
    0,
  ],
]);

check(h.findMissingMetaJsonbCheckViolations, "packages/db/src/schema/demo.ts", [
  [
    "flags Drizzle table with meta: jsonb('meta') lacking jsonb_typeof CHECK",
    `export const demo = kabiroSchema.table("demo", { id: uuid("id"), meta: jsonb("meta").default({}).notNull() }, (table) => [check("other", sql\`1 = 1\`)]);`,
    1,
  ],
  [
    "allows Drizzle table with meta: jsonb('meta') and jsonb_typeof(meta) = 'object' CHECK",
    `export const demo = kabiroSchema.table("demo", { id: uuid("id"), meta: jsonb("meta").default({}).notNull() }, (table) => [check("demo_meta_object_check", sql\`jsonb_typeof(\${table.meta}) = 'object'::text\`)]);`,
    0,
  ],
]);

check(h.findDuplicateBoundedCommandViolations, "apps/kabiro/src/demo/service.ts", [
  [
    "flags duplicate JSON byte-size guard regardless of variable name",
    `const payload = JSON.stringify(raw);\nif (new TextEncoder().encode(payload).byteLength > 16_000) throw new Error("too large");`,
    1,
  ],
  [
    "flags duplicate JSON byte-size guard across try/catch lines",
    `let body: string;\ntry {\n  body = JSON.stringify(input);\n} catch {\n  throw new Error("bad");\n}\nif (new TextEncoder().encode(body).byteLength > 32_768) throw new Error("big");`,
    1,
    "apps/kabiro/src/demo/controller.ts",
  ],
  [
    "allows canonical parseBoundedCommand in shared/command-error.ts",
    `const serialized = JSON.stringify(raw);\nif (new TextEncoder().encode(serialized).byteLength > maxBytes) throw err;`,
    0,
    "apps/kabiro/src/shared/command-error.ts",
  ],
  [
    "allows plain text byte-length measurement without JSON.stringify",
    `const bytes = new TextEncoder().encode(document.body).byteLength;`,
    0,
    "apps/kabiro/src/planning/knowledge/page-operations.ts",
  ],
]);

check(h.findUnpinnedDockerfileFromViolations, "deploy/runtime-host/Dockerfile", [
  [
    "flags unpinned external FROM in Dockerfile",
    `FROM docker.io/library/alpine:3.23 AS base\nFROM base AS final\n`,
    1,
  ],
  [
    "allows digest-pinned FROM, stage aliases, ARG images, and scratch",
    [
      `FROM docker.io/library/alpine:3.23@sha256:${"a".repeat(64)} AS base`,
      "FROM --platform=$BUILDPLATFORM base AS build",
      "FROM $BASE_IMAGE AS dynamic",
      "FROM scratch AS minimal",
    ].join("\n"),
    0,
  ],
]);

check(h.findUnmemoizedSolidEffectViolations, "apps/kabiro/src/demo/panel.tsx", [
  [
    "flags inline array literal tuple in createEffect",
    `createEffect(() => [a(), b()], ([x, y]) => { run(x, y); });`,
    { single: "createChangeEffect" },
  ],
  [
    "flags inline array literal with as const in createEffect",
    `createEffect(() => [props.projectID, props.active] as const, ([id]) => { run(id); });`,
    { single: "createChangeEffect" },
  ],
  [
    "flags inline object literal in createEffect",
    `createEffect(() => ({ id: id(), open: open() }), ({ id }) => { run(id); });`,
    { single: "createChangeEffect" },
  ],
  [
    "flags block body returning inline array literal in createEffect",
    `createEffect(() => { if (!ready()) return null; return [a(), b()]; }, (v) => { run(v); });`,
    { single: "createChangeEffect" },
  ],
  [
    "flags unmemoized props.* property chain without previous value param",
    `createEffect(() => props.projectID, (id) => { reset(id); });`,
    { single: "createChangeEffect(() => props.projectID" },
  ],
  [
    "flags unmemoized nested props.* optional chain without previous value param",
    `createEffect(() => props.selected?.id, () => { reset(); });`,
    { single: "createChangeEffect(() => props.selected?.id" },
  ],
  [
    "allows props.* chain when effect callback reads previous value",
    `createEffect(() => props.current.ticket.id, (id, prev) => { if (id !== prev) reset(id); });`,
    null,
  ],
  [
    "allows mount-only createEffect(() => undefined, ...)",
    `createEffect(() => undefined, () => { mount(); });`,
    null,
  ],
  [
    "allows mount-only createEffect(() => true, ...)",
    `createEffect(() => true, () => { attach(); });`,
    null,
  ],
  [
    "allows createEffect with memo/signal identifier",
    `createEffect(selectedKey, (key) => { load(key); });`,
    null,
  ],
  [
    "allows createEffect with scalar signal call or boolean expression",
    `createEffect(() => count(), (n) => { log(n); });\ncreateEffect(() => props.active && !props.locked, (ready) => { if (ready) focus(); });`,
    null,
  ],
  [
    "allows createChangeEffect with inline tuple or props.*",
    `createChangeEffect(() => [a(), b()] as const, ([x]) => { run(x); });\ncreateChangeEffect(() => props.projectID, (id) => { reset(id); });`,
    null,
  ],
]);

check(h.findMissingStaleCacheKeyViolations, "apps/kabiro/src/demo/settings.tsx", [
  [
    "flags createLiveQuery missing staleCacheKey",
    `const q = createLiveQuery({ scope: () => props.id, readSource: (id) => ({ projectId: id, scope: "ticket", resourceId: id }), fetch: load, fallbackError: "err" });`,
    1,
  ],
  [
    "flags generic createLiveQuery<View> missing staleCacheKey",
    `const q = createLiveQuery<SystemData>({ scope: () => props.id, readSource: () => null, fetch: load, fallbackError: "err" });`,
    1,
  ],
  [
    "allows createLiveQuery with staleCacheKey function",
    `const q = createLiveQuery<SystemData>({ scope: () => props.id, readSource: () => null, fetch: load, fallbackError: "err", staleCacheKey: (id) => \`sys:\${id}\` });`,
    0,
  ],
  [
    "allows createLiveQuery with explicit staleCacheKey opt-out",
    `const q = createLiveQuery({ scope: () => props.id, readSource: () => null, fetch: load, fallbackError: "err", staleCacheKey: () => undefined });`,
    0,
  ],
  [
    "allows createLiveQuery with shorthand or method staleCacheKey",
    `const q1 = createLiveQuery({ scope, readSource, fetch, fallbackError: "e", staleCacheKey });\nconst q2 = createLiveQuery({ scope, readSource, fetch, fallbackError: "e", staleCacheKey(s) { return s; } });`,
    0,
  ],
]);

check(h.findObjectKeyedShowViolations, "apps/kabiro/src/demo/view.tsx", [
  [
    "flags indexed lookup inside <Show when={...} keyed>",
    `export function V() { return <Show when={model.epicProposals()[id()]} keyed>{(p) => <div>{p.title}</div>}</Show>; }`,
    1,
  ],
  [
    "flags object accessor calls draft()/proposal()/entry()/snapshot() inside <Show keyed>",
    `export function V() { return <><Show keyed when={draft()}>{() => <div />}</Show><Show when={activeProposal()} keyed>{() => <div />}</Show><Show when={props.snapshot()} keyed>{() => <div />}</Show></>; }`,
    3,
  ],
  [
    "flags detail()/item()/view()/selected() inside <Show keyed>",
    `export function V() { return <><Show when={detail()} keyed>{() => <div />}</Show><Show when={item()} keyed>{() => <div />}</Show><Show when={view()} keyed>{() => <div />}</Show><Show when={selected()} keyed>{() => <div />}</Show></>; }`,
    4,
  ],
  [
    "allows scalar ID/key/slug/template/typeof expressions in <Show keyed>",
    `export function V() { return <><Show when={selectedProjectID()} keyed>{() => <div />}</Show><Show when={draftId()} keyed>{() => <div />}</Show><Show when={mountedKey()} keyed>{() => <div />}</Show><Show when={proposalSlug()} keyed>{() => <div />}</Show><Show when={state().selectedID} keyed>{() => <div />}</Show><Show when={workspaceView()} keyed>{() => <div />}</Show><Show when={\`\${a()}:\${b()}\`} keyed>{() => <div />}</Show><Show when={typeof x() === "string" ? x() : undefined} keyed>{() => <div />}</Show></>; }`,
    0,
  ],
  [
    "allows unkeyed <Show> and keyed={false} on data objects",
    `export function V() { return <><Show when={draft()}>{() => <div />}</Show><Show when={draft()} keyed={false}>{() => <div />}</Show></>; }`,
    0,
  ],
]);

check(h.findRawServerCallReadInEffectViolations, "apps/kabiro/src/demo/panel.tsx", [
  [
    "flags serverCall(get*(...)) inside createEffect in .tsx",
    `createEffect(() => props.id, (id) => { void serverCall(getTicketDetail({ data: [id] })); });`,
    1,
  ],
  [
    "flags serverCall(list*(...)) inside createEffect in .tsx",
    `createEffect(() => props.id, (id) => { void serverCall(listProjectDeployTargets({ data: [id] })); });`,
    1,
  ],
  [
    "allows serverCall(get*(...)) inside createLiveQuery fetch",
    `const q = createLiveQuery({ scope: () => props.id, readSource: () => null, fetch: (id) => serverCall(getTicketDetail({ data: [id] })), fallbackError: "e", staleCacheKey: (id) => id });`,
    0,
  ],
  [
    "allows serverCall(get*(...)) inside event handler outside createEffect",
    `async function onRefresh() { return serverCall(getTicketDetail({ data: [id()] })); }`,
    0,
  ],
  [
    "allows mutation serverCall(save*(...)) inside createEffect",
    `createEffect(draft, (value) => { void serverCall(saveDesktopState({ data: [value] })); });`,
    0,
  ],
  [
    "ignores non-.tsx files",
    `createEffect(id, (v) => { void serverCall(getTicketDetail({ data: [v] })); });`,
    0,
    "apps/kabiro/src/demo/reads.ts",
  ],
  [
    "flags direct imported platform/server-functions get*/list* read inside createEffect in .tsx",
    [
      `import { getTicketDetail, listProjects } from "../../platform/server-functions/planning";`,
      `createEffect(() => props.id, (id) => { void getTicketDetail({ data: [id] }); void listProjects({ data: [] }); });`,
    ].join("\n"),
    2,
  ],
  [
    "flags Starter server-functions read and useServerFn alias inside createEffect/createChangeEffect",
    [
      `import { useServerFn } from "@tanstack/solid-start";`,
      `import { getSession } from "./server-functions/session.ts";`,
      `const readSession = useServerFn(getSession);`,
      `createChangeEffect(() => props.id, () => { void readSession(); });`,
    ].join("\n"),
    { single: "direct server-function read readSession(...)" },
    "templates/starter-app/src/web.tsx",
  ],
  [
    "allows direct imported server-function read inside createLiveQuery fetch, createMemo, or event handler",
    [
      `import { getTicketDetail, saveDesktopState } from "../../platform/server-functions/planning";`,
      `const q = createLiveQuery({ scope: () => props.id, readSource: () => null, fetch: (id) => getTicketDetail({ data: [id] }), fallbackError: "e", staleCacheKey: (id) => id });`,
      `const data = createMemo(() => getTicketDetail({ data: [props.id] }));`,
      `async function onRefresh() { return getTicketDetail({ data: [props.id] }); }`,
      `createEffect(draft, (value) => { void saveDesktopState({ data: [value] }); });`,
    ].join("\n"),
    0,
  ],
]);

check(h.findOneShotSolidEffectViolations, "apps/kabiro/src/demo/panel.tsx", [
  [
    "flags one-shot createEffect(() => undefined, ...)",
    `createEffect(() => undefined, () => { mount(); });`,
    { single: "onSettled" },
  ],
  [
    "flags one-shot createEffect(() => null|true|0|{}, ...)",
    [
      `createEffect(() => null, () => { a(); });`,
      `createEffect(() => true, () => { b(); });`,
      `createEffect(() => 0, () => { c(); });`,
      `createEffect(() => {}, () => { d(); });`,
      `createEffect(() => { return undefined; }, () => { e(); });`,
    ].join("\n"),
    5,
  ],
  [
    "allows reactive createEffect and onSettled",
    [
      `createEffect(() => count(), (n) => { log(n); });`,
      `createEffect(selectedKey, (key) => { load(key); });`,
      `onSettled(() => { mount(); return () => unmount(); });`,
    ].join("\n"),
    0,
  ],
]);

check(h.findSolidLegacyApiViolations, "apps/kabiro/src/demo/view.tsx", [
  [
    "flags Solid 1.x classList= and use:/on:/attr:/bool: JSX directives on native elements",
    `export function V() { return <div classList={{ active: true }} use:tip={1} on:click={fn} attr:title="t" bool:hidden={true} />; }`,
    5,
  ],
  [
    "allows Solid 2.0 native JSX attributes and custom component props",
    [
      `import { createEffect, createSignal, Errored, For, Loading, onSettled, Show } from "solid-js";`,
      `export function V() { return <button type="button" class="btn" data-state="open" onClick={() => {}}><Custom classList={{ a: true }} /></button>; }`,
    ].join("\n"),
    0,
  ],
]);

check(h.findSolidPropsDestructuringViolations, "apps/kabiro/src/demo/view.tsx", [
  [
    "flags props destructuring in uppercase FunctionDeclaration returning JSX",
    `export function Panel({ title, count }: { title: string; count: number }) { return <div>{title}: {count}</div>; }`,
    { single: "props destructuring in Solid JSX component Panel" },
  ],
  [
    "flags props destructuring in uppercase arrow/default component and route component callbacks",
    [
      `const Badge = ({ label }: { label: string }) => <span>{label}</span>;`,
      `export default function ({ open }: { open: boolean }) { return <Show when={open}><div /></Show>; }`,
      `export const Route = createFileRoute("/")({ errorComponent: ({ error }) => <p>{String(error)}</p> });`,
    ].join("\n"),
    3,
  ],
  [
    "allows props parameter, non-JSX helpers, router data callbacks, and anonymous render props",
    [
      `export function Panel(props: { title: string }) { return <div>{props.title}</div>; }`,
      `function formatUser({ first, last }: { first: string; last: string }) { return \`\${first} \${last}\`; }`,
      `function BuildConfig({ id }: { id: string }) { return { id }; }`,
      `export const Route = createFileRoute("/")({ loader: ({ params }) => load(params.id), beforeLoad: ({ context }) => context });`,
      `export function Host() { return <Toolbar render={({ selectedText, dismiss }) => <button onClick={dismiss}>{selectedText}</button>} />; }`,
    ].join("\n"),
    0,
  ],
]);

check(
  h.findServerFunctionValidatorViolations,
  "apps/kabiro/src/platform/server-functions/demo.ts",
  [
    [
      "flags exported createServerFn missing .validator(...)",
      `import { createServerFn } from "@tanstack/solid-start";\nexport const run = createServerFn({ method: "POST" }).middleware([writeMiddleware]).handler(async () => 1);`,
      { single: "must declare .validator(...)" },
    ],
    [
      "flags pass-through identity arrow .validator((args) => args) and cast/block variants",
      [
        `import { createServerFn } from "@tanstack/solid-start";`,
        `export const a = createServerFn({ method: "POST" }).validator((args) => args).handler(async () => 1);`,
        `export const b = createServerFn({ method: "POST" }).validator((args: unknown) => args as string).handler(async () => 1);`,
        `export const c = createServerFn({ method: "POST" }).validator((input) => { return input; }).handler(async () => 1);`,
      ].join("\n"),
      3,
    ],
    [
      "allows exported createServerFn with Zod validator and ignores non-serverFn exports",
      [
        `import { createMiddleware, createServerFn } from "@tanstack/solid-start";`,
        `export const sessionMiddleware = createMiddleware({ type: "function" }).server(({ next }) => next());`,
        `export const getSession = createServerFn({ method: "POST" }).validator(emptyInputSchema).handler(async () => null);`,
        `export const saveItem = createServerFn({ method: "POST" }).validator((args) => schema.parse(args)).handler(async ({ data }) => data);`,
      ].join("\n"),
      0,
      "templates/starter-app/src/server-functions/session.ts",
    ],
  ],
);

check(h.findNullRouteComponentViolations, "apps/kabiro/src/routes/stub.tsx", [
  [
    "flags stub route component: () => null and block/method variants",
    [
      `export const R1 = createFileRoute("/a")({ component: () => null });`,
      `export const R2 = createFileRoute("/b")({ component: () => { return null; } });`,
      `export const R3 = createFileRoute("/c")({ component() { return null; } });`,
    ].join("\n"),
    3,
  ],
  [
    "allows real route component functions and JSX components",
    [
      `export const R1 = createFileRoute("/")({ component: IndexPage });`,
      `export const R2 = createFileRoute("/home")({ component: () => <main /> });`,
    ].join("\n"),
    0,
    "templates/starter-app/src/routes/index.tsx",
  ],
]);

check(h.findRawServerEndpointFetchViolations, "apps/kabiro/src/app/ui/view.tsx", [
  [
    "flags raw fetch('/_server/...') and window/globalThis/URL/template variants",
    [
      `await fetch("/_server/data/getBootstrap", { method: "POST" });`,
      `await window.fetch(\`/_server/\${id}\`);`,
      `await globalThis.fetch(\`\${origin}/_server/data/\${id}\`);`,
      `await fetch(new URL("/_server/fn", location.origin));`,
    ].join("\n"),
    4,
  ],
  [
    "allows normal API fetches and server-side pathname checks",
    [
      `await fetch("/api/auth/sign-out", { method: "POST" });`,
      `if (url.pathname.startsWith("/_server/")) return handle(request);`,
    ].join("\n"),
    0,
    "templates/starter-app/src/server.ts",
  ],
]);

check(h.findZeroAssertionTestViolations, "apps/kabiro/src/demo/demo.test.ts", [
  [
    "flags zero-assertion test callback",
    `test("empty zombie", async () => { await doSetup(); });`,
    { single: "zero-assertion test callback" },
  ],
  [
    "flags zero-assertion test.each callback",
    `test.each([1, 2])("no assert %d", (n) => { const doubled = n * 2; void doubled; });`,
    { single: "zero-assertion test callback" },
  ],
  [
    "flags test calling only a non-asserting local helper",
    `function setupOnly() { return 42; }\ntest("no assert helper", () => { setupOnly(); });`,
    1,
  ],
  [
    "allows test with expect/assert/check/verify or rejects/resolves",
    [
      `test("expect", () => { expect(1).toBe(1); });`,
      `test("assert", () => { assert.equal(1, 1); });`,
      `test("helper prefix", () => { verifyState("ok"); });`,
      `test("rejects", async () => { await expect(Promise.reject(new Error("x"))).rejects.toThrow("x"); });`,
    ].join("\n"),
    0,
  ],
  [
    "allows test delegating to a local asserting helper or test.each row runner",
    [
      `function runScenario() { expect(true).toBe(true); }`,
      `test("delegates", () => withOwned(runScenario));`,
      `test.each([{ name: "a", run: () => expect(1).toBe(1) }])("$name", ({ run }) => run());`,
    ].join("\n"),
    0,
  ],
  [
    "allows test-factory wrapper forwarding callback parameter",
    `function domainTest(name: string, fn: (f: Fixture) => Promise<void>) { test(name, () => withFixture(fn)); }`,
    0,
  ],
]);

const ACTIVE_GO_ENV = new Set(["KABIRO_REAL_CI_E2E"]);
check(
  (file, source) => h.findOrphanedGoEnvSkipViolations(file, source, ACTIVE_GO_ENV),
  "services/runtime-connector/connector/demo_test.go",
  [
    [
      "flags orphaned Go os.Getenv KABIRO_* t.Skip",
      `func TestOld(t *testing.T) {\n\tif os.Getenv("KABIRO_DEAD_FLAG") != "1" {\n\t\tt.Skip("legacy")\n\t}\n}\n`,
      { single: "KABIRO_DEAD_FLAG" },
    ],
    [
      "flags orphaned Go two-line os.Getenv KABIRO_* early return",
      `func TestOldReturn(t *testing.T) {\n\tflag := os.Getenv("KABIRO_LEGACY_MODE")\n\tif flag == "" {\n\t\treturn\n\t}\n}\n`,
      { single: "KABIRO_LEGACY_MODE" },
    ],
    [
      "allows Go env skip referenced in active workflows/scripts",
      `func TestCI(t *testing.T) {\n\tif os.Getenv("KABIRO_REAL_CI_E2E") != "1" {\n\t\tt.Skip("ci only")\n\t}\n}\n`,
      0,
    ],
    [
      "allows self-driven Go subprocess helper setting its own KABIRO_* env var",
      `func TestParent(t *testing.T) {\n\tcmd.Env = append(os.Environ(), "KABIRO_SUBPROC_TEST=1")\n}\nfunc TestSubproc(t *testing.T) {\n\tif os.Getenv("KABIRO_SUBPROC_TEST") != "1" {\n\t\treturn\n\t}\n}\n`,
      0,
    ],
  ],
);

check(h.findClientPollingLoopViolations, "apps/kabiro/src/demo/panel.tsx", [
  [
    "flags while loop awaiting serverCall in browser code",
    `async function poll(id: string) { while (running()) { const v = await serverCall(getStatus({ data: [id] })); setV(v); } }`,
    { single: "serverCall()" },
  ],
  [
    "flags while loop awaiting fetch in browser code",
    `async function poll() { while (Date.now() < deadline) { const r = await fetch("/api/health"); if (r.ok) break; } }`,
    { single: "fetch()" },
  ],
  [
    "flags do-while loop awaiting serverCall in browser code",
    `async function poll() { do { await serverCall(getTicket({ data: ["1"] })); } while (dirty); }`,
    { single: "serverCall()" },
  ],
  [
    "allows SSE/chunk reader loop when fetch is outside the while loop",
    `async function stream(url: string) {\n  const res = await fetch(url);\n  const reader = res.body!.getReader();\n  while (true) { const { done, value } = await reader.read(); if (done) break; handle(value); }\n}`,
    0,
  ],
  [
    "allows while loop without serverCall or fetch",
    `async function drain() { while (queue.length > 0) { await processNext(queue.shift()); } }`,
    0,
  ],
]);

check(h.findBeforeSendDbTransactionViolations, "apps/kabiro/src/demo/controller.ts", [
  [
    "flags database.client.begin inside const beforeSend callback",
    `const beforeSend = async (send: () => void) => { await database.client.begin(async () => { send(); }); };`,
    { single: "database.client.begin()" },
  ],
  [
    "flags drizzleTransaction inside inline beforeSend property callback",
    `await dispatch({ beforeSend: async (send) => { await drizzleTransaction(sql).select().from(t); send(); } });`,
    { single: "drizzleTransaction()" },
  ],
  [
    "flags database.client.begin inside inline (send) => callback passed to hub.parentOperation",
    `await hub.parentOperation(id, op, async (send) => { await deps.database.client.begin(async () => { send(); }); });`,
    { single: "database.client.begin()" },
  ],
  [
    "allows allowlisted transport.ts beforeSend serialization",
    `await hub.parentOperation(id, op, async (send) => { await database.client.begin(async (sql) => { await drizzleTransaction(sql).select(); send(); }); });`,
    0,
    "apps/kabiro/src/agents/agent/transport.ts",
  ],
  [
    "allows beforeSend callback without DB transactions",
    `const beforeSend = async (send: () => void) => { signal.throwIfAborted(); send(); };`,
    0,
  ],
]);

check(h.findUnusedProcStartViolations, "test/integration/demo.test.ts", [
  [
    "flags kabiroProcess .start() when .base is never read",
    `const proc = await kabiroProcess();\nawait proc.start();\nconst db = proc.connect();\nexpect(db).toBeDefined();`,
    { single: "unused kabiroProcess proc.start()" },
  ],
  [
    "flags withOwnedResource(kabiroProcess) .start() when .base is never read",
    `await withOwnedResource(kabiroProcess, async (owned) => { await owned.start(); const db = owned.connect(); expect(db).toBeDefined(); });`,
    { single: "unused kabiroProcess owned.start()" },
  ],
  [
    "allows kabiroProcess .start() when .base is read",
    `const proc = await kabiroProcess();\nawait proc.start();\nconst res = await fetch(\`\${proc.base}/health\`);\nexpect(res.ok).toBe(true);`,
    0,
  ],
  [
    "allows kabiroProcess without calling .start()",
    `const proc = await kabiroProcess();\nconst db = proc.connect();\nexpect(db).toBeDefined();`,
    0,
  ],
  [
    "ignores non-kabiroProcess controller .start() calls",
    `const proc = await kabiroProcess();\nconst ctrl = createController(proc.connect());\nawait ctrl.start("id");\nexpect(ctrl).toBeDefined();`,
    0,
  ],
]);

describe("Kabiro hygiene checks", () => {
  test.each(cases)("$name", ({ run }) => run());
});
