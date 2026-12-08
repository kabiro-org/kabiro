import { expect, test } from "bun:test";
import { buildBrowserResultInput } from "#domain/conversation/browser-tools";
import { verificationToolCatalogue } from "#domain/conversation/verification";
import { RuntimeParentOperationError } from "#domain/runtime/errors";
import { SubstrateRPCError } from "#runtime-kubernetes/substrate-control";
import { ComputeCapacityError } from "../../platform/usage/api";
import {
  isTransientRenewalFailure,
  reopenableBrowserFailure,
  safeBrowserFailureMessage,
} from "./browser-controller-types";
import {
  browserMcpResult,
  createBuildBrowserEndpoint,
  decodeBuildBrowserCall,
} from "./browser-endpoint";

type Ep = ReturnType<typeof createBuildBrowserEndpoint>;
const rpc = async (ep: Ep, method: string, params: unknown, bearer = "Bearer owned") =>
  ep(
    new Request("https://kabiro.invalid/internal/build-browser/owned", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: bearer },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
    "owned",
  );

test("MCP facade routes Verification reads and desktop QA tools with server-owned authority", async () => {
  const turnID = crypto.randomUUID();
  const verificationID = crypto.randomUUID();
  const calls: unknown[] = [];
  const authorize = async (_id: string, b: string | null) =>
    b === "Bearer owned" ? { session: { turnID }, ownerToken: "owned-lease" } : null;

  const ep = createBuildBrowserEndpoint(
    { authorize } as unknown as Parameters<typeof createBuildBrowserEndpoint>[0],
    undefined,
    undefined,
    undefined,
    {
      tools: async (id) => {
        expect(id).toBe(turnID);
        return verificationToolCatalogue;
      },
      call: async (...a) => {
        calls.push(a);
        return { content: [{ type: "text", text: "bounded failed-step output" }] };
      },
    },
  );
  const args = { verificationId: verificationID, jobId: 1, attempt: 2, step: 1 };
  const listed = await (await rpc(ep, "tools/list", {})).json();
  const okRes = await (
    await rpc(ep, "tools/call", { name: "verification_read", arguments: args })
  ).json();
  const badRes = await (
    await rpc(ep, "tools/call", {
      name: "verification_read",
      arguments: { ...args, url: "https://foreign.invalid" },
    })
  ).json();
  const unauth = await rpc(
    ep,
    "tools/call",
    { name: "verification_read", arguments: args },
    "Bearer foreign",
  );
  expect([
    listed.result.tools.some((t: { name: string }) => t.name === "verification_read"),
    okRes.result.content[0].text,
    badRes.error.code,
    unauth.status,
    calls.length,
  ]).toEqual([true, "bounded failed-step output", -32602, 403, 1]);
  expect(calls[0]).toEqual([
    turnID,
    "owned-lease",
    { name: "verification_read", arguments: { ...args, offset: 0 } },
  ]);

  const dispatched: unknown[] = [];
  const deskEp = createBuildBrowserEndpoint(
    {
      authorize,
      callDesktop: async (_s: unknown, _t: unknown, call: { name: string }) => {
        dispatched.push(call);
        return { content: [{ type: "text", text: `ok:${call.name}` }] };
      },
    } as unknown as Parameters<typeof createBuildBrowserEndpoint>[0],
    {
      tools: async () => [],
      call: async () => ({ content: [] }),
      observeBrowser: async () => {},
    } as unknown as NonNullable<Parameters<typeof createBuildBrowserEndpoint>[1]>,
  );
  const dList = (await (await rpc(deskEp, "tools/list", {})).json()) as {
    result: { tools: { name: string }[] };
  };
  const dNames = dList.result.tools.map((t) => t.name);
  const dRes = (await (
    await rpc(deskEp, "tools/call", {
      name: "desktop_shell",
      arguments: { command: "curl /health" },
    })
  ).json()) as {
    result: { content: { text: string }[] };
  };
  expect([
    dNames.includes("desktop_snapshot"),
    dNames.includes("desktop_shell"),
    dRes.result.content[0]?.text,
  ]).toEqual([true, true, "ok:desktop_shell"]);
  expect(dispatched).toEqual([
    { name: "desktop_shell", arguments: { command: "curl /health", timeoutMs: 30_000 } },
  ]);
});

test("decodeBuildBrowserCall strips _meta and rejects invalid arguments; browserMcpResult bounds provenance", () => {
  const call = { name: "browser_screenshot" as const, arguments: {} };
  expect(
    decodeBuildBrowserCall({
      ...call,
      _meta: { "ai.opencode/sessionID": "ses_foreign", progressToken: "p" },
    }),
  ).toEqual(call);
  for (const bad of [
    { ...call, sessionID: "ses_other" },
    { ...call, arbitrary: true },
    { ...call, arguments: { url: "https://example.invalid" } },
    { ...call, arguments: { script: "return 1" } },
    { ...call, _meta: "not-an-object" },
    { name: "evaluate_script", arguments: {} },
  ])
    expect(decodeBuildBrowserCall(bad)).toBeNull();

  const ctx = {
    sessionId: crypto.randomUUID(),
    turnId: crypto.randomUUID(),
    runtimeAttemptId: crypto.randomUUID(),
    generation: 1,
    app: "app",
    headCommit: "a".repeat(40),
    workingTreeModified: true,
    observedAt: "2020-01-01T00:00:00.000Z",
    recordingTimeMs: 0,
  };
  const img = { type: "image" as const, mimeType: "image/jpeg" as const, data: "owned-image" };
  const res = browserMcpResult({
    structuredContent: ctx,
    content: [{ type: "text", text: "x".repeat(32_768) }, img],
  });
  const t0 = res.content[0];
  if (t0?.type !== "text") throw new Error("Missing context");
  expect([
    buildBrowserResultInput.safeParse(res).success,
    t0.text.includes(JSON.stringify(ctx)),
    t0.text.length,
    t0.text.endsWith("[Kabiro truncated this App observation]"),
  ]).toEqual([true, true, 32_768, true]);
  expect([res.structuredContent, res.content[1]]).toEqual([ctx, img]);

  const laterCtx = { ...ctx, observedAt: "2026-01-01T00:00:00.000Z", recordingTimeMs: 750 };
  const later = browserMcpResult({ structuredContent: laterCtx, content: [img] });
  expect(buildBrowserResultInput.parse(later).structuredContent).toEqual(laterCtx);
  expect(later.content).toEqual([
    { type: "text", text: `Kabiro observation: ${JSON.stringify(laterCtx)}` },
    img,
  ]);

  const multi = browserMcpResult({
    structuredContent: ctx,
    content: [{ type: "text", text: "界".repeat(12_000) }],
  }).content[0];
  if (multi?.type !== "text") throw new Error("Missing multilingual");
  expect(Buffer.byteLength(multi.text)).toBeLessThanOrEqual(32_768);
  expect(multi.text).not.toContain("\ufffd");

  const err = { isError: true, content: [{ type: "text" as const, text: "No App action ran" }] };
  expect(browserMcpResult(err)).toBe(err);
});

test.each([
  {
    label: "Native Browser Resume unconfirmed",
    cause: new Error("Native Browser Resume is unconfirmed; its RPC was not repeated"),
    reopenable: true,
    transient: true,
    safe: "Native Browser Resume is unconfirmed; its RPC was not repeated",
  },
  {
    label: "Native Browser identity unconfirmed",
    cause: new Error("Native Browser identity was not confirmed"),
    reopenable: true,
    transient: true,
    safe: "Native Browser identity was not confirmed",
  },
  {
    label: "Native Browser TLS unconfirmed",
    cause: new Error("Native Browser TLS connection was not confirmed"),
    reopenable: true,
    transient: true,
    safe: "Native Browser TLS connection was not confirmed",
  },
  {
    label: "Native Browser operation timed out",
    cause: new Error("Native Browser operation timed out; do not replay it"),
    reopenable: true,
    transient: true,
    safe: "Native Browser operation timed out; do not replay it",
  },
  {
    label: "Native Browser connection ended",
    cause: new Error("Native Browser connection ended; do not replay unknown operations"),
    reopenable: true,
    transient: true,
    safe: "Native Browser connection ended; do not replay unknown operations",
  },
  {
    label: "SubstrateRPCError Unavailable",
    cause: new SubstrateRPCError("Unavailable", "internal router detail"),
    reopenable: true,
    transient: true,
    safe: "Native Browser compute operation was not confirmed",
  },
  {
    label: "SubstrateRPCError ResourceExhausted",
    cause: new SubstrateRPCError("ResourceExhausted", "no worker capacity"),
    reopenable: true,
    transient: false,
    safe: "Native Browser compute operation was not confirmed",
  },
  {
    label: "ComputeCapacityError",
    cause: new ComputeCapacityError(),
    reopenable: true,
    transient: true,
    safe: "Compute allowance is occupied. Existing work and source editing remain available.",
  },
  {
    label: "Untrusted RuntimeParentOperationError secret is refused",
    cause: new RuntimeParentOperationError("browser-call", "Native Browser secret-token"),
    reopenable: false,
    transient: false,
    safe: null,
  },
  {
    label: "RuntimeParentOperationError Runtime channel disconnected is not reopenable",
    cause: new RuntimeParentOperationError("browser-call", "Runtime channel disconnected"),
    reopenable: false,
    transient: false,
    safe: null,
  },
])("classifies browser failure cleanly: $label", ({ cause, reopenable, transient, safe }) => {
  expect(reopenableBrowserFailure(cause)).toBe(reopenable);
  expect(isTransientRenewalFailure(cause)).toBe(transient);
  expect(safeBrowserFailureMessage(cause)).toBe(safe);
});
