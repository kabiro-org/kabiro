import { describe, expect, test } from "bun:test";
import {
  findAdvisoryLock32BitViolations,
  findBlobStoreInTransactionViolations,
  findBrowserGatewayRootExecViolations,
  findCssLayerDisplayOverrideViolations,
  findDeprecatedZodV3Violations,
  findDuplicateBoundedCommandViolations,
  findEmptyCatchViolations,
  findFreshWriteAuthViolations,
  findGoPrivilegeHardeningViolations,
  findLegacyTooltipViolations,
  findLifecycleTimerSprawlViolations,
  findMissingMetaJsonbCheckViolations,
  findMissingStaleCacheKeyViolations,
  findNonApiAuthorizeViolations,
  findObjectKeyedShowViolations,
  findOversizedClassAttributeViolations,
  findRawServerCallReadInEffectViolations,
  findSignalPropBagViolations,
  findSolidErroredAccessorViolations,
  findSuppressionViolations,
  findTestContractViolations,
  findUnboundedFormDataViolations,
  findUnmemoizedSolidEffectViolations,
  findUnpinnedDockerfileFromViolations,
  findUnpooledCoordinationViolations,
  findUnsafeShellRunnerViolations,
  findUnsafeTokenCompareViolations,
  hasControlledInputOnInput,
  hasRawSelectElement,
  hasRawTextareaElement,
  hasRawTextInputElement,
} from "../../scripts/testing/hygiene";

describe("Kabiro hygiene checks", () => {
  test.each([
    {
      name: "rejects interface with >15 Accessor props",
      source: `import type { Accessor } from "solid-js";\ninterface GiantProps {\n${Array.from(
        { length: 16 },
        (_, i) => `  s${i}: Accessor<string>;`,
      ).join("\n")}\n}\n`,
      expected: "exceeds 15 Accessor props (16)",
    },
    {
      name: "rejects interface with >15 SourceAccessor props",
      source: `import type { SourceAccessor } from "solid-js";\ninterface GiantSourceProps {\n${Array.from(
        { length: 16 },
        (_, i) => `  s${i}: SourceAccessor<string>;`,
      ).join("\n")}\n}\n`,
      expected: "exceeds 15 Accessor props (16)",
    },
    {
      name: "rejects type alias literal with >15 Accessor props",
      source: `import type { Accessor } from "solid-js";\ntype GiantBag = {\n${Array.from(
        { length: 17 },
        (_, i) => `  s${i}: Accessor<number>;`,
      ).join("\n")}\n};\n`,
      expected: "exceeds 15 Accessor props (17)",
    },
    {
      name: "allows interface with 15 Accessor props",
      source: `import type { Accessor } from "solid-js";\ninterface OkProps {\n${Array.from(
        { length: 15 },
        (_, i) => `  s${i}: Accessor<string>;`,
      ).join("\n")}\n}\n`,
      expected: null,
    },
  ])("$name", ({ source, expected }) => {
    const violations = findSignalPropBagViolations("apps/kabiro/src/demo/view.tsx", source);
    if (expected === null) {
      expect(violations).toEqual([]);
    } else {
      expect(violations.some((v) => v.includes(expected))).toBe(true);
    }
  });

  test.each([
    {
      name: "rejects raw-SQL-string mock DB",
      source: `const db = (q: string) => q.${"includes"}('SELECT * FROM kabiro.tickets');`,
      expected: "raw-SQL-string mock DB",
    },
    {
      name: "rejects prompt-substring mock LLM",
      source: `const llm = (prompt: string) => prompt.${"includes"}("summarize") ? "ok" : "no";`,
      expected: "prompt-substring mock LLM",
    },
    {
      name: "rejects static CSS source-file grep test",
      source: `const css = ${"readFileSync"}("apps/kabiro/src/app/styles/style.${"css"}", "utf8");`,
      expected: "static CSS/TSX source-file grep",
    },
    {
      name: "allows real behavior test",
      source: `expect(formatTitle("hello")).toBe("Hello");`,
      expected: null,
    },
  ])("$name", ({ source, expected }) => {
    const violations = findTestContractViolations("apps/kabiro/src/demo/demo.test.ts", source);
    if (expected === null) {
      expect(violations).toEqual([]);
    } else {
      expect(violations.some((v) => v.includes(expected))).toBe(true);
    }
  });

  test.each([
    {
      name: "flags raw text/search <input> elements",
      source: `<input type="search" placeholder="Filter" />`,
      expected: true,
    },
    {
      name: "allows file/checkbox/hidden <input> elements",
      source: `<input type="file" /><input type="checkbox" /><input type="hidden" />`,
      expected: false,
    },
    {
      name: "allows Kabiro wrapped <Input>",
      source: `<Input type="search" placeholder="Filter" />`,
      expected: false,
    },
  ])("$name", ({ source, expected }) => {
    expect(hasRawTextInputElement(source)).toBe(expected);
  });

  test.each([
    {
      name: "flags raw <select>",
      source: `<select value="a"></select>`,
      select: true,
      textarea: false,
    },
    {
      name: "flags raw <textarea>",
      source: `<textarea rows={3} />`,
      select: false,
      textarea: true,
    },
    {
      name: "allows wrapped ChoiceSelect and Textarea",
      source: `<ChoiceSelect /><Textarea />`,
      select: false,
      textarea: false,
    },
  ])("$name", ({ source, select, textarea }) => {
    expect(hasRawSelectElement(source)).toBe(select);
    expect(hasRawTextareaElement(source)).toBe(textarea);
  });

  test.each([
    {
      name: "flags direct database.coordination() call",
      source: `const sql = database.coordination();\nawait sql\`SELECT 1\`;`,
      expected: 1,
    },
    {
      name: "allows pooled withAdvisoryLock helper",
      source: `await withAdvisoryLock(database, "k", async (sql) => sql\`SELECT 1\`);`,
      expected: 0,
    },
  ])("$name", ({ source, expected }) => {
    expect(findUnpooledCoordinationViolations("apps/kabiro/src/demo/a.ts", source)).toHaveLength(
      expected,
    );
  });

  test.each([
    {
      name: "flags ...process.env spread inside Bun.spawn",
      source: `Bun.spawn(["/bin/sh", "-c", script], { env: { ...process.env, FOO: "1" } });`,
      expected: 1,
    },
    {
      name: "flags JSON.stringify inside shell script template",
      source: `const s = ["set -euo pipefail", \`cd "$WORKDIR"/\${JSON.stringify(dir)}\`].join("\\n");`,
      expected: 1,
    },
    {
      name: "allows allowlisted env and single-quote shell escaping",
      source: `Bun.spawn(["/bin/sh", "-c", \`set -euo pipefail\\ncd "\${shellQuote(dir)}"\`], { env: { PATH: "/usr/bin" } });`,
      expected: 0,
    },
  ])("$name", ({ source, expected }) => {
    expect(
      findUnsafeShellRunnerViolations("apps/kabiro/src/coding/deploy-targets/runner.ts", source),
    ).toHaveLength(expected);
  });

  test.each([
    {
      name: "flags authorizeAPI used for /runtime/ route",
      source: `async function upgradePreview(url: URL, request: Request) {\n  if (url.pathname.match(/^\\/runtime\\/([0-9a-f-]+)\\/desktop\\/vnc$/)) {\n    await accessController.authorizeAPI(request, userID);\n  }\n}`,
      expected: 1,
    },
    {
      name: "allows requireRuntime used for /runtime/ route",
      source: `async function upgradePreview(url: URL, request: Request) {\n  if (url.pathname.match(/^\\/runtime\\/([0-9a-f-]+)\\/desktop\\/vnc$/)) {\n    await accessController.requireRuntime(userID, attemptID, "app");\n  }\n}`,
      expected: 0,
    },
  ])("$name", ({ source, expected }) => {
    expect(
      findNonApiAuthorizeViolations("apps/kabiro/src/platform/server/transport.ts", source),
    ).toHaveLength(expected);
  });

  test.each([
    {
      name: "flags sensitive server function using kabiroWrite instead of kabiroFreshWrite",
      source: `export const saveModelConnection = createServerFn({ method: "POST" }).handler(async (input) => kabiroWrite(async () => input));`,
      expected: 1,
    },
    {
      name: "allows sensitive server function using kabiroFreshWrite",
      source: `export const saveModelConnection = createServerFn({ method: "POST" }).handler(async (input) => kabiroFreshWrite(async () => input));`,
      expected: 0,
    },
  ])("$name", ({ source, expected }) => {
    expect(
      findFreshWriteAuthViolations("apps/kabiro/src/platform/server-functions/models.ts", source),
    ).toHaveLength(expected);
  });

  test.each([
    {
      name: "flags legacy data-tooltip attribute",
      source: `<button data-tooltip="Save">Save</button>`,
      expected: 1,
    },
    {
      name: "allows accessible data-tip attribute",
      source: `<button data-tip="Save">Save</button>`,
      expected: 0,
    },
  ])("$name", ({ source, expected }) => {
    expect(findLegacyTooltipViolations("apps/kabiro/src/demo/view.tsx", source)).toHaveLength(
      expected,
    );
  });

  test.each([
    {
      name: "flags browser gateway exec.Command without privilege drop",
      source: `package browser\nfunc runUnsafe() {\n\tcmd := exec.Command("/bin/sh", "-c", "id")\n\t_ = cmd.Run()\n}\n`,
      expected: 1,
    },
    {
      name: "allows browser gateway exec.Command with prepareNativeBrowserProcess",
      source: `package browser\nfunc runSafe() {\n\tcmd := exec.Command("/bin/sh", "-c", "id")\n\tprepareNativeBrowserProcess(cmd)\n\t_ = cmd.Run()\n}\n`,
      expected: 0,
    },
    {
      name: "allows browser gateway exec.Command with prepareDesktopProcess",
      source: `package browser\nfunc runSafeDesktop() {\n\tcmd := exec.CommandContext(ctx, bin, args...)\n\tprepareDesktopProcess(cmd)\n\t_ = cmd.Run()\n}\n`,
      expected: 0,
    },
  ])("$name", ({ source, expected }) => {
    expect(
      findBrowserGatewayRootExecViolations(
        "services/runtime-connector/internal/browser/desktop_driver.go",
        source,
      ),
    ).toHaveLength(expected);
  });

  test.each([
    {
      name: "flags empty catch block without rationale comment",
      source: `try { work(); } catch {}`,
      expected: 1,
    },
    {
      name: "allows catch block with explicit rationale comment",
      source: `try { work(); } catch {\n  // Socket may already be closed.\n}`,
      expected: 0,
    },
    {
      name: "ignores catch inside string literal",
      source: `const s = "try{}catch{}";`,
      expected: 0,
    },
  ])("$name", ({ source, expected }) => {
    expect(findEmptyCatchViolations("apps/kabiro/src/demo/a.ts", source)).toHaveLength(expected);
  });

  test.each([
    {
      name: "flags @ts-ignore comment",
      source: `// @ts-ignore\nconst x = 1;`,
      expected: 1,
    },
    {
      name: "flags biome-ignore without reason",
      source: `// biome-ignore lint/a11y/useKeyWithClickEvents\nconst x = 1;`,
      expected: 1,
    },
    {
      name: "allows biome-ignore with explicit reason",
      source: `// biome-ignore lint/a11y/useKeyWithClickEvents: delegated to button\nconst x = 1;`,
      expected: 0,
    },
  ])("$name", ({ source, expected }) => {
    expect(findSuppressionViolations("apps/kabiro/src/demo/a.ts", source)).toHaveLength(expected);
  });

  test.each([
    {
      name: "flags <Input> with onInput instead of onValueChange",
      source: `<Input value={x()} onInput={(e) => setX(e.currentTarget.value)} />`,
      expected: true,
    },
    {
      name: "flags <Textarea> with onInput instead of onValueChange",
      source: `<Textarea value={x()} onInput={(e) => setX(e.currentTarget.value)} />`,
      expected: true,
    },
    {
      name: "allows <Input> with onValueChange",
      source: `<Input value={x()} onValueChange={setX} />`,
      expected: false,
    },
  ])("$name", ({ source, expected }) => {
    expect(hasControlledInputOnInput(source)).toBe(expected);
  });

  test.each([
    {
      name: "flags desktopX11Recorder exec.Command without privilege drop",
      source: `package browser\nfunc (r *desktopX11Recorder) Start(ctx context.Context) error {\n\tgrab := exec.CommandContext(ctx, "/usr/bin/ffmpeg")\n\tencode := exec.CommandContext(ctx, "/usr/local/bin/kabiro-recording-encoder")\n\t_ = prepareNativeBrowserProcess(grab)\n\treturn encode.Start()\n}\n`,
      expected: 1,
    },
    {
      name: "allows desktopX11Recorder when every exec.Command drops privileges",
      source: `package browser\nfunc (r *desktopX11Recorder) Start(ctx context.Context) error {\n\tgrab := exec.CommandContext(ctx, "/usr/bin/ffmpeg")\n\t_ = prepareNativeBrowserProcess(grab)\n\tencode := exec.CommandContext(ctx, "/usr/local/bin/kabiro-recording-encoder")\n\t_ = prepareNativeBrowserProcess(encode)\n\treturn encode.Start()\n}\n`,
      expected: 0,
    },
  ])("$name", ({ source, expected }) => {
    expect(
      findBrowserGatewayRootExecViolations(
        "services/runtime-connector/internal/browser/desktop_recording.go",
        source,
      ),
    ).toHaveLength(expected);
  });

  test.each([
    {
      name: "flags thread-local unix.Prctl(PR_SET_NO_NEW_PRIVS)",
      source: `if err := unix.Prctl(unix.PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0); err != nil { return err }`,
      expected: 1,
    },
    {
      name: "allows AllThreadsSyscall6 PR_SET_NO_NEW_PRIVS",
      source: `if _, _, errno := syscall.AllThreadsSyscall6(unix.SYS_PRCTL, unix.PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0, 0); errno != 0 { return errno }`,
      expected: 0,
    },
    {
      name: "flags syscall.Credential omitting Groups",
      source: `cmd.SysProcAttr.Credential = &syscall.Credential{Uid: 1000, Gid: 1000}`,
      expected: 1,
    },
    {
      name: "allows syscall.Credential with explicit empty Groups",
      source: `cmd.SysProcAttr.Credential = &syscall.Credential{Uid: 1000, Gid: 1000, Groups: []uint32{}}`,
      expected: 0,
    },
  ])("$name", ({ source, expected }) => {
    expect(
      findGoPrivilegeHardeningViolations("services/runtime-connector/internal/gitops/x.go", source),
    ).toHaveLength(expected);
  });

  test.each([
    {
      name: "flags Solid 2 <Errored> fallback passing accessor directly to isChunkLoadError/plainErrorFor",
      source: `export function B() { return <Errored fallback={(cause) => <p>{isChunkLoadError(cause) ? "a" : plainErrorFor(cause)}</p>}><div /></Errored>; }`,
      expected: 2,
    },
    {
      name: "allows Solid 2 <Errored> fallback unwrapping cause()",
      source: `export function B() { return <Errored fallback={(cause) => <p>{isChunkLoadError(cause()) ? "a" : plainErrorFor(cause())}</p>}><div /></Errored>; }`,
      expected: 0,
    },
  ])("$name", ({ source, expected }) => {
    expect(
      findSolidErroredAccessorViolations("apps/kabiro/src/app/ui/feedback.tsx", source),
    ).toHaveLength(expected);
  });

  test.each([
    {
      name: "flags direct request.formData()",
      source: `const form = await request.formData();`,
      expected: 1,
    },
    {
      name: "flags direct request.json()",
      source: `const body = await request.json();`,
      expected: 1,
    },
    {
      name: "allows boundedRequest.formData() and readBoundedJSON()",
      source: `const form = await boundedRequest.formData();\nconst body = await readBoundedJSON(request, { maxBytes: 16384 });`,
      expected: 0,
    },
  ])("$name", ({ source, expected }) => {
    expect(
      findUnboundedFormDataViolations("apps/kabiro/src/integrations/voice/routes.ts", source),
    ).toHaveLength(expected);
  });

  test.each([
    {
      name: "flags non-constant-time runtimeModelToken comparison",
      source: `const token = runtimeModelToken(secret, id, gen);\nconst ok = request.headers.get("authorization") === \`Bearer \${token}\`;`,
      expected: 1,
    },
    {
      name: "allows timingSafeEqual runtimeModelToken comparison",
      source: `const token = runtimeModelToken(secret, id, gen);\nconst ok = timingSafeEqual(Buffer.from(auth), Buffer.from(token));`,
      expected: 0,
    },
  ])("$name", ({ source, expected }) => {
    expect(
      findUnsafeTokenCompareViolations("apps/kabiro/src/agents/models/relay.ts", source),
    ).toHaveLength(expected);
  });

  test.each([
    {
      name: "flags deprecated Zod v3 z.string().url()",
      source: `const s = z.object({ url: z.string().url() });`,
      expected: 1,
    },
    {
      name: "flags deprecated Zod v3 .passthrough()",
      source: `const s = z.object({ id: z.string() }).passthrough();`,
      expected: 1,
    },
    {
      name: "allows Zod v4 z.url() and .loose()",
      source: `const s = z.object({ url: z.url(), id: z.uuid() }).loose();`,
      expected: 0,
    },
  ])("$name", ({ source, expected }) => {
    expect(findDeprecatedZodV3Violations("packages/forge/src/x.ts", source)).toHaveLength(expected);
  });

  test.each([
    {
      name: "flags 32-bit hashtext() advisory lock",
      source: `await sql\`SELECT pg_advisory_xact_lock(hashtext(\${key}))\`;`,
      expected: 1,
    },
    {
      name: "allows 64-bit hashtextextended(key, 0) advisory lock",
      source: `await sql\`SELECT pg_advisory_xact_lock(hashtextextended(\${key}, 0))\`;`,
      expected: 0,
    },
  ])("$name", ({ source, expected }) => {
    expect(
      findAdvisoryLock32BitViolations("apps/kabiro/src/demo/controller.ts", source),
    ).toHaveLength(expected);
  });

  test("flags signal prop bags using () => T getters to evade Accessor<T> cap", () => {
    const members = [
      ...Array.from({ length: 10 }, (_, i) => `a${i}: Accessor<string>;`),
      ...Array.from({ length: 6 }, (_, i) => `b${i}: () => number;`),
      `action: () => void;`,
      `save: () => Promise<void>;`,
    ].join("\n  ");
    const source = `export interface BigBag {\n  ${members}\n}`;
    expect(findSignalPropBagViolations("apps/kabiro/src/demo/bag.ts", source)).toHaveLength(1);
  });

  test.each([
    {
      name: "flags oversized inline JSX class attribute (>1400 chars)",
      source: `export function V() { return <div class="${"a ".repeat(750)}" />; }`,
      expected: 1,
    },
    {
      name: "allows bounded inline JSX class attribute",
      source: `export function V() { return <div class="flex items-center gap-2" />; }`,
      expected: 0,
    },
  ])("$name", ({ source, expected }) => {
    expect(
      findOversizedClassAttributeViolations("apps/kabiro/src/demo/view.tsx", source),
    ).toHaveLength(expected);
  });

  test.each([
    {
      name: "flags lifecycle timer sprawl (>6 timers)",
      source: Array.from({ length: 7 }, (_, i) => `jobs.every("f${i}", fn, 5000);`).join("\n"),
      expected: 1,
    },
    {
      name: "allows consolidated lifecycle lanes (<=6 timers)",
      source: Array.from({ length: 4 }, () => `jobs.lane(5000, [], true);`).join("\n"),
      expected: 0,
    },
  ])("$name", ({ source, expected }) => {
    expect(
      findLifecycleTimerSprawlViolations("apps/kabiro/src/platform/server/lifecycle.ts", source),
    ).toHaveLength(expected);
  });

  test.each([
    {
      name: "flags storeTextBlob inside sql.begin transaction callback",
      source: `await sql.begin(async (tx) => { const ref = await storeTextBlob("notes", body); return ref; });`,
      expected: 1,
    },
    {
      name: "flags storeJsonBlob and storeBinaryBlob inside database.client.begin",
      source: `await database.client.begin(async (tx) => { await storeJsonBlob("a", x); await storeBinaryBlob("b", y); });`,
      expected: 2,
    },
    {
      name: "allows blob upload before opening database.client.begin",
      source: `const ref = await storeTextBlob("notes", body);\nawait database.client.begin(async (tx) => { return ref; });`,
      expected: 0,
    },
  ])("$name", ({ source, expected }) => {
    expect(
      findBlobStoreInTransactionViolations("apps/kabiro/src/demo/store.ts", source),
    ).toHaveLength(expected);
  });

  test.each([
    {
      name: "flags Drizzle table with meta: jsonb('meta') lacking jsonb_typeof CHECK",
      source: `export const demo = kabiroSchema.table("demo", { id: uuid("id"), meta: jsonb("meta").default({}).notNull() }, (table) => [check("other", sql\`1 = 1\`)]);`,
      expected: 1,
    },
    {
      name: "allows Drizzle table with meta: jsonb('meta') and jsonb_typeof(meta) = 'object' CHECK",
      source: `export const demo = kabiroSchema.table("demo", { id: uuid("id"), meta: jsonb("meta").default({}).notNull() }, (table) => [check("demo_meta_object_check", sql\`jsonb_typeof(\${table.meta}) = 'object'::text\`)]);`,
      expected: 0,
    },
  ])("$name", ({ source, expected }) => {
    expect(
      findMissingMetaJsonbCheckViolations("packages/db/src/schema/demo.ts", source),
    ).toHaveLength(expected);
  });

  test.each([
    {
      name: "flags duplicate JSON byte-size guard regardless of variable name",
      file: "apps/kabiro/src/demo/service.ts",
      source: `const payload = JSON.stringify(raw);\nif (new TextEncoder().encode(payload).byteLength > 16_000) throw new Error("too large");`,
      expected: 1,
    },
    {
      name: "flags duplicate JSON byte-size guard across try/catch lines",
      file: "apps/kabiro/src/demo/controller.ts",
      source: `let body: string;\ntry {\n  body = JSON.stringify(input);\n} catch {\n  throw new Error("bad");\n}\nif (new TextEncoder().encode(body).byteLength > 32_768) throw new Error("big");`,
      expected: 1,
    },
    {
      name: "allows canonical parseBoundedCommand in shared/command-error.ts",
      file: "apps/kabiro/src/shared/command-error.ts",
      source: `const serialized = JSON.stringify(raw);\nif (new TextEncoder().encode(serialized).byteLength > maxBytes) throw err;`,
      expected: 0,
    },
    {
      name: "allows plain text byte-length measurement without JSON.stringify",
      file: "apps/kabiro/src/planning/knowledge/page-operations.ts",
      source: `const bytes = new TextEncoder().encode(document.body).byteLength;`,
      expected: 0,
    },
  ])("$name", ({ file, source, expected }) => {
    expect(findDuplicateBoundedCommandViolations(file, source)).toHaveLength(expected);
  });

  test.each([
    {
      name: "flags unpinned external FROM in Dockerfile",
      source: `FROM docker.io/library/alpine:3.23 AS base\nFROM base AS final\n`,
      expected: 1,
    },
    {
      name: "allows digest-pinned FROM, stage aliases, ARG images, and scratch",
      source: [
        `FROM docker.io/library/alpine:3.23@sha256:${"a".repeat(64)} AS base`,
        "FROM --platform=$BUILDPLATFORM base AS build",
        "FROM $BASE_IMAGE AS dynamic",
        "FROM scratch AS minimal",
      ].join("\n"),
      expected: 0,
    },
  ])("$name", ({ source, expected }) => {
    expect(
      findUnpinnedDockerfileFromViolations("deploy/runtime-host/Dockerfile", source),
    ).toHaveLength(expected);
  });

  test.each([
    {
      name: "flags inline array literal tuple in createEffect",
      source: `createEffect(() => [a(), b()], ([x, y]) => { run(x, y); });`,
      expected: "createChangeEffect",
    },
    {
      name: "flags inline array literal with as const in createEffect",
      source: `createEffect(() => [props.projectID, props.active] as const, ([id]) => { run(id); });`,
      expected: "createChangeEffect",
    },
    {
      name: "flags inline object literal in createEffect",
      source: `createEffect(() => ({ id: id(), open: open() }), ({ id }) => { run(id); });`,
      expected: "createChangeEffect",
    },
    {
      name: "flags block body returning inline array literal in createEffect",
      source: `createEffect(() => { if (!ready()) return null; return [a(), b()]; }, (v) => { run(v); });`,
      expected: "createChangeEffect",
    },
    {
      name: "flags unmemoized props.* property chain without previous value param",
      source: `createEffect(() => props.projectID, (id) => { reset(id); });`,
      expected: "createChangeEffect(() => props.projectID",
    },
    {
      name: "flags unmemoized nested props.* optional chain without previous value param",
      source: `createEffect(() => props.selected?.id, () => { reset(); });`,
      expected: "createChangeEffect(() => props.selected?.id",
    },
    {
      name: "allows props.* chain when effect callback reads previous value",
      source: `createEffect(() => props.current.ticket.id, (id, prev) => { if (id !== prev) reset(id); });`,
      expected: null,
    },
    {
      name: "allows mount-only createEffect(() => undefined, ...)",
      source: `createEffect(() => undefined, () => { mount(); });`,
      expected: null,
    },
    {
      name: "allows mount-only createEffect(() => true, ...)",
      source: `createEffect(() => true, () => { attach(); });`,
      expected: null,
    },
    {
      name: "allows createEffect with memo/signal identifier",
      source: `createEffect(selectedKey, (key) => { load(key); });`,
      expected: null,
    },
    {
      name: "allows createEffect with scalar signal call or boolean expression",
      source: `createEffect(() => count(), (n) => { log(n); });\ncreateEffect(() => props.active && !props.locked, (ready) => { if (ready) focus(); });`,
      expected: null,
    },
    {
      name: "allows createChangeEffect with inline tuple or props.*",
      source: `createChangeEffect(() => [a(), b()] as const, ([x]) => { run(x); });\ncreateChangeEffect(() => props.projectID, (id) => { reset(id); });`,
      expected: null,
    },
  ])("$name", ({ source, expected }) => {
    const violations = findUnmemoizedSolidEffectViolations(
      "apps/kabiro/src/demo/panel.tsx",
      source,
    );
    if (expected === null) {
      expect(violations).toEqual([]);
    } else {
      expect(violations).toHaveLength(1);
      expect(violations[0]).toContain(expected);
    }
  });

  test.each([
    {
      name: "flags createLiveQuery missing staleCacheKey",
      source: `const q = createLiveQuery({ scope: () => props.id, readSource: (id) => ({ projectId: id, scope: "ticket", resourceId: id }), fetch: load, fallbackError: "err" });`,
      expected: 1,
    },
    {
      name: "flags generic createLiveQuery<View> missing staleCacheKey",
      source: `const q = createLiveQuery<SystemData>({ scope: () => props.id, readSource: () => null, fetch: load, fallbackError: "err" });`,
      expected: 1,
    },
    {
      name: "allows createLiveQuery with staleCacheKey function",
      source: `const q = createLiveQuery<SystemData>({ scope: () => props.id, readSource: () => null, fetch: load, fallbackError: "err", staleCacheKey: (id) => \`sys:\${id}\` });`,
      expected: 0,
    },
    {
      name: "allows createLiveQuery with explicit staleCacheKey opt-out",
      source: `const q = createLiveQuery({ scope: () => props.id, readSource: () => null, fetch: load, fallbackError: "err", staleCacheKey: () => undefined });`,
      expected: 0,
    },
    {
      name: "allows createLiveQuery with shorthand or method staleCacheKey",
      source: `const q1 = createLiveQuery({ scope, readSource, fetch, fallbackError: "e", staleCacheKey });\nconst q2 = createLiveQuery({ scope, readSource, fetch, fallbackError: "e", staleCacheKey(s) { return s; } });`,
      expected: 0,
    },
  ])("$name", ({ source, expected }) => {
    expect(
      findMissingStaleCacheKeyViolations("apps/kabiro/src/demo/settings.tsx", source),
    ).toHaveLength(expected);
  });

  test.each([
    {
      name: "flags indexed lookup inside <Show when={...} keyed>",
      source: `export function V() { return <Show when={model.epicProposals()[id()]} keyed>{(p) => <div>{p.title}</div>}</Show>; }`,
      expected: 1,
    },
    {
      name: "flags object accessor calls draft()/proposal()/entry()/snapshot() inside <Show keyed>",
      source: `export function V() { return <><Show keyed when={draft()}>{() => <div />}</Show><Show when={activeProposal()} keyed>{() => <div />}</Show><Show when={props.snapshot()} keyed>{() => <div />}</Show></>; }`,
      expected: 3,
    },
    {
      name: "flags detail()/item()/view()/selected() inside <Show keyed>",
      source: `export function V() { return <><Show when={detail()} keyed>{() => <div />}</Show><Show when={item()} keyed>{() => <div />}</Show><Show when={view()} keyed>{() => <div />}</Show><Show when={selected()} keyed>{() => <div />}</Show></>; }`,
      expected: 4,
    },
    {
      name: "allows scalar ID/key/slug/template/typeof expressions in <Show keyed>",
      source: `export function V() { return <><Show when={selectedProjectID()} keyed>{() => <div />}</Show><Show when={draftId()} keyed>{() => <div />}</Show><Show when={mountedKey()} keyed>{() => <div />}</Show><Show when={proposalSlug()} keyed>{() => <div />}</Show><Show when={state().selectedID} keyed>{() => <div />}</Show><Show when={workspaceView()} keyed>{() => <div />}</Show><Show when={\`\${a()}:\${b()}\`} keyed>{() => <div />}</Show><Show when={typeof x() === "string" ? x() : undefined} keyed>{() => <div />}</Show></>; }`,
      expected: 0,
    },
    {
      name: "allows unkeyed <Show> and keyed={false} on data objects",
      source: `export function V() { return <><Show when={draft()}>{() => <div />}</Show><Show when={draft()} keyed={false}>{() => <div />}</Show></>; }`,
      expected: 0,
    },
  ])("$name", ({ source, expected }) => {
    expect(findObjectKeyedShowViolations("apps/kabiro/src/demo/view.tsx", source)).toHaveLength(
      expected,
    );
  });

  test.each([
    {
      name: "flags serverCall(get*(...)) inside createEffect in .tsx",
      file: "apps/kabiro/src/demo/panel.tsx",
      source: `createEffect(() => props.id, (id) => { void serverCall(getTicketDetail({ data: [id] })); });`,
      expected: 1,
    },
    {
      name: "flags serverCall(list*(...)) inside createEffect in .tsx",
      file: "apps/kabiro/src/demo/panel.tsx",
      source: `createEffect(() => props.id, (id) => { void serverCall(listProjectDeployTargets({ data: [id] })); });`,
      expected: 1,
    },
    {
      name: "allows serverCall(get*(...)) inside createLiveQuery fetch",
      file: "apps/kabiro/src/demo/panel.tsx",
      source: `const q = createLiveQuery({ scope: () => props.id, readSource: () => null, fetch: (id) => serverCall(getTicketDetail({ data: [id] })), fallbackError: "e", staleCacheKey: (id) => id });`,
      expected: 0,
    },
    {
      name: "allows serverCall(get*(...)) inside event handler outside createEffect",
      file: "apps/kabiro/src/demo/panel.tsx",
      source: `async function onRefresh() { return serverCall(getTicketDetail({ data: [id()] })); }`,
      expected: 0,
    },
    {
      name: "allows mutation serverCall(save*(...)) inside createEffect",
      file: "apps/kabiro/src/demo/panel.tsx",
      source: `createEffect(draft, (value) => { void serverCall(saveDesktopState({ data: [value] })); });`,
      expected: 0,
    },
    {
      name: "ignores non-.tsx files",
      file: "apps/kabiro/src/demo/reads.ts",
      source: `createEffect(id, (v) => { void serverCall(getTicketDetail({ data: [v] })); });`,
      expected: 0,
    },
  ])("$name", ({ file, source, expected }) => {
    expect(findRawServerCallReadInEffectViolations(file, source)).toHaveLength(expected);
  });

  test.each([
    {
      name: "flags .workspace-navigation-trigger display override inside @layer components",
      source: `@layer components {\n  @media (max-width: 760px) {\n    .settings-content .workspace-navigation-trigger {\n      display: inline-flex;\n    }\n  }\n}\n`,
      expected: 1,
    },
    {
      name: "flags media-query display override on .settings-content inside @layer components",
      source: `@layer components {\n  @media (max-width: 760px) {\n    .settings-content .workspace-action-leading {\n      display: flex;\n    }\n  }\n}\n`,
      expected: 1,
    },
    {
      name: "flags unlayered .workspace-navigation-trigger display override",
      source: `@media (max-width: 760px) {\n  .workspace-navigation-trigger {\n    display: inline-flex;\n  }\n}\n`,
      expected: 1,
    },
    {
      name: "allows .workspace-navigation-trigger and .settings-content display overrides inside @layer utilities",
      source: `@layer ui-sdk, theme, base, components, utilities;\n@layer utilities {\n  @media (max-width: 760px) {\n    .settings-content .workspace-navigation-trigger {\n      display: inline-flex;\n    }\n    .settings-content .workspace-action-leading {\n      display: flex;\n    }\n  }\n}\n`,
      expected: 0,
    },
    {
      name: "allows non-display media rules on .settings-content inside @layer components",
      source: `@layer components {\n  @media (max-width: 760px) {\n    .settings-content .skill-library-heading {\n      padding-inline: 1rem;\n    }\n  }\n}\n`,
      expected: 0,
    },
  ])("$name", ({ source, expected }) => {
    expect(
      findCssLayerDisplayOverrideViolations("apps/kabiro/src/app/styles/surfaces.css", source),
    ).toHaveLength(expected);
  });
});
