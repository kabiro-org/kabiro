import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type {
  APIRequestContext,
  APIResponse,
  Request as BrowserRequest,
  Page,
  Route,
} from "@playwright/test";
import {
  decodeResponse as decodeNativeResponse,
  serializeString,
} from "@solidjs/web/server-functions/client";
import { agentActivityStream } from "../../apps/kabiro/src/agent/activity-stream";
import { type AgentView, agentViewSchema } from "../../apps/kabiro/src/agent/contracts";
import type { Bootstrap } from "../../apps/kabiro/src/bootstrap/contracts";
import { kabiroBuildDirectory } from "../../apps/kabiro/src/build-directory";
import { streamConversation } from "../../apps/kabiro/src/conversation-stream";
import {
  type ConversationStreamEvent,
  conversationViewSchema,
} from "../../apps/kabiro/src/project-agent/contracts";
import type {
  KabiroFunctionContext,
  KabiroServices,
} from "../../apps/kabiro/src/server-functions/context";
import { createServerFunctionEndpoint } from "../../apps/kabiro/src/server-functions/endpoint";
import { serverCall } from "../../apps/kabiro/src/server-functions/result";

const serviceFunctions = {
  repositoryMirrors: {
    getRepositoryMirrorProjects: "projects",
    getRepositoryMirrors: "get",
    createRepositoryMirror: "create",
    removeRepositoryMirror: "remove",
    syncRepositoryMirrors: "sync",
    acknowledgeRepositoryMirrorOperation: "acknowledge",
  },
  learning: {
    getLearning: "get",
    saveLearning: "set",
    decideLearning: "decide",
    rollbackLearning: "rollback",
    reviewLearningNow: "reviewNow",
  },
  inbox: {
    getInbox: "list",
    getAttentionPeople: "people",
    getTicketAttention: "ticket",
    setTicketResponsibility: "responsibility",
    setTicketFollowing: "follow",
    markInboxItem: "receipt",
  },
  runtime: {
    startPersonalWorkspace: "startPersonal",
    startTicketWorkspace: "startTicket",
    stopRuntimeAttempt: "stop",
    cancelChange: "cancelChange",
    getChanges: "changes",
    getRuntimeAttempts: "attempts",
    getProjectPreviews: "previews",
    ensureStaging: "ensureStaging",
  },
  agent: {
    getAgentView: "get",
    getAgentActivity: "activity",
    startCoding: "start",
    resumeCoding: "resume",
    stopCoding: "stop",
    sendCodingPrompt: "prompt",
    requestCodingChanges: "requestChanges",
  },
  conversations: {
    getConversation: "get",
    sendConversationMessage: "message",
    observeConversationTurn: "observe",
    answerConversationQuestion: "answer",
    confirmEpicProposal: "confirmEpic",
  },
  delivery: {
    getDeliverySettings: "settings",
    configureDelivery: "configure",
    getDelivery: "get",
    approveDelivery: "approve",
    retryCandidateReview: "retryReview",
    retryStagingPromotion: "retryPromotion",
    resumeVerification: "resumeChecks",
  },
  projects: {
    getProjects: "list",
    registerProject: "register",
  },
  tickets: {
    cancelTicketImplementation: "cancelImplementation",
    getTicketDetail: "detail",
    saveTicketDocument: "save",
    saveTicketTechnicalDesign: "saveTechnicalDesign",
    createTicketFollowUp: "followUp",
    trashTicket: "trash",
    restoreTicket: "restore",
    implementTicket: "implement",
  },
  knowledge: {
    getKnowledgeGeneration: "generation",
    generateKnowledge: "generate",
    saveKnowledgePage: "save",
    archiveKnowledgePage: "archive",
    restoreKnowledgePage: "restore",
    getKnowledgeSources: "sources",
    getKnowledgeHistory: "history",
    searchKnowledge: "search",
    getRepositoryDocuments: "documents",
    getRepositoryDocument: "document",
  },
  workspaces: {
    getWorkspaceSource: "getSource",
    ensureWorkspaceSource: "ensureSource",
    ensurePersonalSource: "ensurePersonalSource",
    ensureChangeSource: "ensureChangeSource",
    getDeveloperIDE: "getEditor",
    ensureDeveloperIDE: "ensureEditor",
    stopDeveloperIDE: "stopEditor",
  },
  attachments: {
    getAttachmentUsage: "usage",
    getAttachmentMetadata: "metadata",
    beginAttachment: "begin",
    retainAttachmentDraft: "retainDraft",
  },
  writer: {
    getChangeWriterStatus: "status",
    takeOverChangeEditing: "takeOver",
    requestChangeEditing: "request",
    approveChangeEditing: "approve",
    releaseChangeEditing: "release",
    takeOverIdleEditing: "takeIdle",
    recordChangeEditingActivity: "activity",
  },
  review: {
    getVisualReview: "get",
    createReviewFeedback: "create",
    updateReviewFeedback: "update",
    sendReviewRevision: "send",
  },
  projectAgents: {
    getProjectAgentsStudio: "snapshot",
    runProjectAgentWorkflow: "runWorkflow",
    compareProjectAgentPrompt: "comparePrompt",
    getProjectAgentEvalSummary: "evalSummary",
  },
  mcp: {
    getMCPLibrary: "get",
    saveMCPDefinition: "save",
    saveMCPCover: "cover",
    saveMCPChoice: "choose",
    proposeMCPSharing: "propose",
    acceptMCPSharing: "accept",
    connectMCP: "connect",
    reviewMCPAccess: "review",
    grantMCPProject: "grant",
    disconnectMCP: "disconnect",
  },
  inputs: {
    getProjectInputs: "get",
    saveProjectInput: "save",
    disableProjectInput: "disable",
    rotateProjectInput: "rotate",
  },
  skills: {
    getSkillLibrary: "library",
    getSkillInvocations: "invocations",
    previewSkillImport: "previewImport",
    previewRepositorySkill: "previewRepository",
    saveSkill: "save",
    saveSkillCover: "cover",
    saveSkillChoice: "choose",
    proposeSkillSharing: "propose",
    acceptSkillSharing: "accept",
    getSkillRevision: "revision",
    checkSkillSourceUpdate: "sourceUpdate",
    setSkillPublication: "setPublication",
  },
  setup: {
    getSetupDraft: "draft",
    beginSetupDraft: "begin",
    startAnotherSetupDraft: "startAnother",
    saveSetupDraft: "save",
    createSetupProject: "create",
    checkSetupProject: "check",
    retrySetupProject: "retry",
    getSetupInspection: "inspection",
    startSetupInspection: "inspect",
    confirmSetupInspection: "confirm",
    stopSetupInspection: "stop",
    getSetupReadiness: "readiness",
    retrySetupTask: "retryTask",
  },
  bootstrap: {
    getBootstrap: "get",
    getModelAvailability: "modelAvailability",
  },
  usage: {
    getUsage: "get",
    getCurrentCompute: "compute",
    saveUsage: "set",
    getContractPrices: "rates",
    saveContractPrices: "setRate",
  },
  models: {
    getModelSettings: "get",
    saveModelSettings: "set",
    getProjectModels: "inherited",
    saveProjectModels: "setProject",
    savePersonalModels: "setPersonal",
    getModelConnections: "catalogue",
    getModelConnection: "connection",
    saveModelConnection: "saveConnection",
    adoptDeploymentModelConnection: "adoptDeployment",
    selectModelRole: "selectRole",
  },
  environments: {
    getEnvironment: "get",
    saveEnvironment: "save",
    discardEnvironmentSave: "discard",
  },
  releases: {
    getProjectReleases: "view",
    publishProjectRelease: "publish",
    reconcileProjectRelease: "reconcile",
    createReleaseAccess: "createAccess",
    rotateReleaseAccess: "rotateAccess",
    revokeReleaseAccess: "revokeAccess",
    endProjectPublication: "end",
  },
  access: {
    getSecurityPolicy: "policy",
    getAuthenticationState: "authentication",
    getPasswordChangeState: "passwordChange",
    changeOwnPassword: "changePassword",
    getSignOutDestination: "signOutDestination",
    endOwnSessions: "endOwnSessions",
    getAccounts: "users",
    createAccount: "createUser",
    setAccountAccess: "setAccountAccess",
    endAccountSessions: "endAccountSessions",
    getProjectMembers: "members",
    saveProjectMember: "setMember",
    removeProjectMember: "removeMember",
    getIdentityConfiguration: "identityConfiguration",
    saveIdentityConfiguration: "saveIdentity",
    activateIdentityConfiguration: "activateIdentity",
  },
} as const;

type ServiceDoubles = { [K in keyof KabiroServices]?: Partial<KabiroServices[K]> };
type Functions = typeof import("../../apps/kabiro/src/server-functions/releases") &
  typeof import("../../apps/kabiro/src/server-functions/repository-mirrors") &
  typeof import("../../apps/kabiro/src/server-functions/learning") &
  typeof import("../../apps/kabiro/src/server-functions/inbox") &
  typeof import("../../apps/kabiro/src/server-functions/models") &
  typeof import("../../apps/kabiro/src/server-functions/runtime") &
  typeof import("../../apps/kabiro/src/server-functions/agent") &
  typeof import("../../apps/kabiro/src/server-functions/conversations") &
  typeof import("../../apps/kabiro/src/server-functions/tickets") &
  typeof import("../../apps/kabiro/src/server-functions/projects") &
  typeof import("../../apps/kabiro/src/server-functions/delivery") &
  typeof import("../../apps/kabiro/src/server-functions/knowledge") &
  typeof import("../../apps/kabiro/src/server-functions/workspaces") &
  typeof import("../../apps/kabiro/src/server-functions/attachments") &
  typeof import("../../apps/kabiro/src/server-functions/writer") &
  typeof import("../../apps/kabiro/src/server-functions/review") &
  typeof import("../../apps/kabiro/src/server-functions/mcp") &
  typeof import("../../apps/kabiro/src/server-functions/inputs") &
  typeof import("../../apps/kabiro/src/server-functions/skills") &
  typeof import("../../apps/kabiro/src/server-functions/setup") &
  typeof import("../../apps/kabiro/src/server-functions/bootstrap") &
  typeof import("../../apps/kabiro/src/server-functions/access") &
  typeof import("../../apps/kabiro/src/server-functions/environments") &
  typeof import("../../apps/kabiro/src/server-functions/usage");
type FunctionName = {
  [K in keyof Functions]: Functions[K] extends (...args: never[]) => unknown ? K : never;
}[keyof Functions];
type BufferedFunctionName = Exclude<
  FunctionName,
  "getAgentActivity" | "sendConversationMessage" | "observeConversationTurn"
>;
type FunctionResult<N extends FunctionName> = Awaited<ReturnType<Functions[N]>>;

// Each build uses its compiler-produced entry and function identities.
// Development references resolve by name; opaque hashes are never guessed.
export async function compiledKabiroEndpoint(
  options: Omit<Parameters<typeof createServerFunctionEndpoint>[0], "handle" | "publicFunctionIDs">,
  entrypoint = resolve(kabiroBuildDirectory(), "server/entry.js"),
) {
  const entry: typeof import("../../apps/kabiro/src/start-server") = await import(
    pathToFileURL(entrypoint).href
  );
  const manifest = compiledManifest(entry);
  const applicationEntry = resolve(kabiroBuildDirectory(), "server/entry.js");
  const callerManifest =
    entrypoint === applicationEntry
      ? manifest
      : compiledManifest(await import(pathToFileURL(applicationEntry).href));
  const endpoint = createServerFunctionEndpoint({
    ...options,
    handle: async (request, options) => entry.default.fetch(request, options),
    publicFunctionIDs: entry.publicFunctionIDs,
    functionIDs: entry.functionIDs,
  });
  return (request: Request) => {
    const target = new URL(request.url);
    // Browser calls identify this component build; direct fixture calls identify
    // the application build. Both must name an actual compiler-produced function.
    const name = functionName(target, manifest) ?? functionName(target, callerManifest);
    const found = manifest.functions.find((item: { name: string }) => item.name === name);
    if (found) target.pathname = `/_server/data/${found.id}`;
    const fixtureRequest = new Request(target, request);
    // A component page has no Start Router to receive a route flight.
    // Keep the native function wire, as in mockKabiroFunctions below.
    fixtureRequest.headers.delete("x-single-flight");
    return endpoint(fixtureRequest);
  };
}

// UI fixtures use the actual compiled functions and wire encoder, injecting
// only service doubles. Unspecified functions go to the real owned server.
export function controlledFunctionNames(services: ServiceDoubles) {
  for (const [service, double] of Object.entries(services)) {
    const functions = serviceFunctions[service as keyof typeof serviceFunctions];
    const mapped = new Set<string>(Object.values(functions ?? {}));
    const missing = Object.keys(double ?? {}).find((method) => !mapped.has(method));
    if (missing)
      throw new Error(`Controlled fixture has no native function mapping: ${service}.${missing}`);
  }
  return Object.entries(serviceFunctions).flatMap(([service, functions]) =>
    Object.entries(functions).flatMap(([name, method]) => {
      const double = services[service as keyof KabiroServices];
      return double && method in double ? [name] : [];
    }),
  );
}

export async function mockKabiroFunctions(
  page: Page,
  services: ServiceDoubles,
  dropResponse?: (name: string) => boolean,
) {
  const names = controlledFunctionNames(services);
  const entryURL = pathToFileURL(resolve(kabiroBuildDirectory(), "server/entry.js")).href;
  const entry: typeof import("../../apps/kabiro/src/start-server") = await import(entryURL);
  const manifest = compiledManifest(entry);
  let network: ReturnType<typeof Bun.serve> | undefined;
  let networkOrigin: string | undefined;
  let networkOpening: Promise<ReturnType<typeof Bun.serve>> | undefined;
  page.once("close", () => {
    void network?.stop(true);
  });
  async function createStreamingEndpoint(origin: string) {
    if (network) {
      if (networkOrigin !== origin) throw new Error("Owned stream fixture changed browser origin");
      return network;
    }
    networkOrigin = origin;
    const endpoint = await compiledKabiroEndpoint({
      origin,
      services: services as KabiroServices,
      session: async () => ({
        user: { id: "owned-browser-fixture" },
        session: { id: "owned-browser-session" },
      }),
      maintenance: async () => false,
      requireFresh: async () => {},
    });
    network = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 180,
      async fetch(request) {
        const cors = {
          "access-control-allow-origin": origin,
          "access-control-allow-credentials": "true",
          "access-control-allow-private-network": "true",
          "access-control-allow-methods": "POST, OPTIONS",
          "access-control-allow-headers":
            "content-type, x-server-function-format, x-server-function-id",
        };
        if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
        const name = functionName(new URL(request.url), manifest);
        if (!name || !names.includes(name))
          return new Response(null, { status: 404, headers: cors });
        const compiled = manifest.functions.find((item) => item.name === name);
        if (!compiled) throw new Error("Compiled streaming function is missing");
        const target = new URL(request.url);
        target.pathname = `/_server/data/${compiled.id}`;
        const fixtureRequest = new Request(target, request);
        fixtureRequest.headers.delete("x-single-flight");
        const response = await endpoint(fixtureRequest);
        // This controlled failure is after the named service has admitted its
        // work, not a second dispatch or a JSON/SSE compatibility encoder.
        if (dropResponse?.(name)) {
          await response.body?.cancel().catch(() => {});
          return new Response(null, { status: 502, headers: cors });
        }
        const headers = new Headers(response.headers);
        for (const [key, value] of Object.entries(cors)) headers.set(key, value);
        return new Response(response.body, { status: response.status, headers });
      },
    });
    if (page.isClosed()) await network.stop(true);
    return network;
  }
  function streamingEndpoint(origin: string) {
    if (networkOrigin && networkOrigin !== origin)
      throw new Error("Owned stream fixture changed browser origin");
    networkOrigin = origin;
    if (network) return Promise.resolve(network);
    networkOpening ??= createStreamingEndpoint(origin);
    return networkOpening;
  }
  const handler = async (route: Route) => {
    const name = functionName(new URL(route.request().url()), manifest);
    if (!name || !names.includes(name)) return route.fallback();
    // Isolated Vite fixtures use another root and therefore another function
    // hash. Resolve the same named function in this proof's compiled manifest.
    const compiled = manifest.functions.find((item: { name: string }) => item.name === name);
    if (!compiled) throw new Error(`Compiled fixture function is missing: ${name}`);
    const input = route.request();
    if (
      name === "getAgentActivity" ||
      name === "sendConversationMessage" ||
      name === "observeConversationTurn"
    ) {
      // Playwright fulfilment buffers a body. Use a real native streaming
      // listener so provisional text, cancellation and reconnect remain real.
      const origin = new URL(input.url()).origin;
      const server = await streamingEndpoint(origin);
      const headers = await input.allHeaders();
      delete headers["host"];
      // DevTools URL overrides can otherwise taint Origin on the cross-port
      // hop. Preserve the authenticated native invocation's original origin.
      return route.continue({
        url: new URL(new URL(input.url()).pathname, server.url).href,
        headers: { ...headers, origin },
      });
    }
    const endpoint = createServerFunctionEndpoint({
      origin: new URL(input.url()).origin,
      services: services as KabiroServices,
      session: async () => ({
        user: { id: "owned-browser-fixture" },
        session: { id: "owned-browser-session" },
      }),
      maintenance: async () => false,
      requireFresh: async () => {},
      handle: async (request, options) => entry.default.fetch(request, options),
      publicFunctionIDs: entry.publicFunctionIDs,
    });
    const body = input.postDataBuffer();
    const target = new URL(input.url());
    target.pathname = `/_server/data/${compiled.id}`;
    // Component fixtures deliberately have no Start Router. Test the real
    // function wire without requesting a route refresh that cannot be consumed.
    // Full Kabiro browser journeys retain the native router flight protocol.
    const headers = new Headers(input.headers());
    headers.delete("x-single-flight");
    const response = await endpoint(
      new Request(target, {
        method: input.method(),
        headers,
        body: body ? new Uint8Array(body).buffer : null,
      }),
    );
    if (dropResponse?.(name)) return route.abort("failed");
    await route.fulfill({
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body: Buffer.from(await response.arrayBuffer()),
    });
  };
  await page.route("**/_server/**", handler);
  return async () => {
    await page.unroute("**/_server/**", handler);
    await network?.stop(true);
  };
}

// Explicit controlled observations for components with scripted lifecycle
// state. The actual compiled function and production native stream encoder
// still run; no old HTTP route or hand-written SSE frame is involved.
export function agentActivityFixture(
  read: (userID: string, changeID: string, history?: boolean) => Promise<AgentView>,
): KabiroServices["agent"]["activity"] {
  return async (userID, changeID, signal, currentSession) =>
    agentActivityStream({
      signal,
      authorize: currentSession,
      read: () => read(userID, changeID, true),
      subscribe: async () => () => {},
      reconcileMS: 250,
      coalesceMS: 0,
    });
}

export function mockAgentView(
  page: Page,
  changeID: string,
  read: (changeID: string, history: boolean) => unknown | Promise<unknown>,
  options: { activity?: boolean; history?: boolean } = {},
) {
  const get: KabiroServices["agent"]["get"] = async (_actor, id, history = true) => {
    if (id !== changeID || (options.history !== undefined && history !== options.history))
      return serverCall(browserFunction(page, "getAgentView", [id, history]));
    return agentViewSchema.parse(await read(id, history));
  };
  return mockKabiroFunctions(page, {
    agent: { get, ...(options.activity ? { activity: agentActivityFixture(get) } : {}) },
  });
}

export function completedConversation(value: unknown): ReadableStream<ConversationStreamEvent> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue({ type: "complete", conversation: conversationViewSchema.parse(value) });
      controller.close();
    },
  });
}

export function conversationCommand(
  base: string,
  projectID: string,
  input: NonNullable<Parameters<Functions["sendConversationMessage"]>[0]>["data"][1],
  headers: HeadersInit = {},
  signal?: AbortSignal,
) {
  return streamConversation(
    (wire) =>
      serverCall(
        callKabiroFunction(base, "sendConversationMessage", [projectID, input], headers, wire),
      ),
    { signal },
    () => {},
  );
}

export async function browserConversation(
  page: Page,
  projectID: string,
  input: NonNullable<Parameters<Functions["sendConversationMessage"]>[0]>["data"][1],
) {
  const base = new URL(page.url()).origin;
  const cookie = (await page.context().cookies(base))
    .map((item) => `${item.name}=${item.value}`)
    .join("; ");
  return conversationCommand(base, projectID, input, { cookie });
}

export function mockUsageFunctions(
  page: Page,
  usage: KabiroFunctionContext["usage"],
  dropResponse?: () => boolean,
) {
  return mockKabiroFunctions(page, { usage }, dropResponse);
}

export function mockBootstrap(page: Page, transform: (value: Bootstrap) => Bootstrap) {
  return mockKabiroFunctions(page, {
    bootstrap: {
      async get() {
        return transform(await serverCall(browserFunction(page, "getBootstrap", [])));
      },
      async modelAvailability() {
        return transform(await serverCall(browserFunction(page, "getBootstrap", [])))
          .modelRelayConfigured;
      },
    },
  });
}

export async function browserBootstrap(page: Page) {
  const value = await serverCall(browserFunction(page, "getBootstrap", []));
  if (!value.session) throw new Error("Owned browser fixture requires an authenticated session");
  return { ...value, session: value.session };
}

export async function authenticatedBootstrap(base: string, headers: HeadersInit) {
  const value = await serverCall(callKabiroFunction(base, "getBootstrap", [], headers));
  if (!value.session) throw new Error("Owned Kabiro fixture requires an authenticated session");
  return { ...value, session: value.session };
}

// Use the compiler's manifest and native argument serializer in non-browser
// controller/live lanes too. IDs and the wire representation are not fixtures.
export async function kabiroFunctionRequest(
  base: string,
  name: string,
  args: unknown[],
  headers: HeadersInit = {},
  signal?: AbortSignal,
) {
  const compiled: typeof import("../../apps/kabiro/src/start-server") = await import(
    pathToFileURL(resolve(kabiroBuildDirectory(), "server/entry.js")).href
  );
  const manifest = compiledManifest(compiled);
  const entry = manifest.functions.find((value: { name: string }) => value.name === name);
  if (!entry) throw new Error(`Compiled Kabiro function is missing: ${name}`);
  const requestHeaders = new Headers(headers);
  requestHeaders.set("content-type", "text/plain");
  requestHeaders.set("x-server-function-format", "0");
  if (!requestHeaders.has("origin")) requestHeaders.set("origin", base);
  return new Request(`${base}/_server/data/${entry.id}`, {
    method: "POST",
    headers: requestHeaders,
    body: await serializeString([{ method: "POST", data: args }]),
    ...(signal ? { signal } : {}),
  });
}

export async function callKabiroFunction<N extends FunctionName>(
  base: string,
  name: N,
  args: NonNullable<Parameters<Functions[N]>[0]>["data"],
  headers: HeadersInit = {},
  signal?: AbortSignal,
): Promise<FunctionResult<N>> {
  const result = await decodeKabiroResponse<FunctionResult<N>>(
    await fetch(
      await kabiroFunctionRequest(base, name, args, headers, signal),
      // Native synchronous checkpoints can exceed Bun's five-minute socket
      // idle timer. Let the lifecycle owner finish; an explicit caller signal
      // still cancels transport, and an uncertain result is never redispatched.
      name === "stopRuntimeAttempt" ? { timeout: false } : undefined,
    ),
  );
  if (result === undefined) throw new Error(`Kabiro function returned no result: ${name}`);
  return result as FunctionResult<N>;
}

export function browserFunction<N extends BufferedFunctionName>(
  page: Page,
  name: N,
  args: NonNullable<Parameters<Functions[N]>[0]>["data"],
): Promise<FunctionResult<N>> {
  return requestFunction(page.request, name, args, new URL(page.url()).origin);
}

// APIRequestContext bypasses page routes. Controlled service doubles must use
// an actual browser request with the same compiled arguments and response wire.
export async function controlledBrowserFunction<N extends BufferedFunctionName>(
  page: Page,
  name: N,
  args: NonNullable<Parameters<Functions[N]>[0]>["data"],
): Promise<FunctionResult<N>> {
  const request = await kabiroFunctionRequest(new URL(page.url()).origin, name, args);
  const result = await page.evaluate(
    async ({ url, headers, body }) => {
      const response = await fetch(url, { method: "POST", headers, body });
      return {
        status: response.status,
        headers: Object.fromEntries(response.headers),
        body: Array.from(new Uint8Array(await response.arrayBuffer())),
      };
    },
    {
      url: request.url,
      headers: Object.fromEntries(request.headers),
      body: await request.text(),
    },
  );
  const decoded = await decodeKabiroResponse<FunctionResult<N>>(
    new Response(new Uint8Array(result.body).buffer, {
      status: result.status,
      headers: result.headers,
    }),
  );
  if (decoded === undefined) throw new Error("Kabiro function returned no result");
  return decoded;
}

export async function requestFunction<N extends BufferedFunctionName>(
  client: APIRequestContext,
  name: N,
  args: NonNullable<Parameters<Functions[N]>[0]>["data"],
  base = process.env["KABIRO_BROWSER_BASE_URL"] ?? "http://127.0.0.1:3000",
): Promise<FunctionResult<N>> {
  const request = await kabiroFunctionRequest(base, name, args);
  const response = await client
    .fetch(request.url, {
      method: request.method,
      headers: Object.fromEntries(request.headers),
      data: await request.text(),
    })
    .catch(() => {
      // Playwright transport errors include the complete request headers.
      // Retain the unconfirmed outcome without publishing session credentials.
      throw new Error(`Kabiro function response is unconfirmed: ${name}`);
    });
  return decodeBrowserFunction<FunctionResult<N>>(response);
}

export async function decodeBrowserFunction<T>(
  response: Pick<APIResponse, "body" | "status" | "headers">,
): Promise<T> {
  const result = await decodeKabiroResponse<T>(
    new Response(new Uint8Array(await response.body()).buffer, {
      status: response.status(),
      headers: response.headers(),
    }),
  );
  if (result === undefined) throw new Error("Kabiro function returned no result");
  return result as T;
}

function compiledManifest(entry: typeof import("../../apps/kabiro/src/start-server")) {
  return {
    functions: Object.entries(entry.kabiroFunctions).map(([name, fn]) => ({
      name,
      id: entry.compiledFunctionID(fn),
    })),
  };
}
function functionName(url: URL, manifest: ReturnType<typeof compiledManifest>) {
  const id = url.pathname.split("/").at(-1) ?? "";
  const compiled = manifest.functions.find((item) => item.id === id);
  if (compiled) return compiled.name;
  // Start uses file/export identities in development, even in an isolated Vite root.
  try {
    const dev = JSON.parse(Buffer.from(id, "base64url").toString("utf8"));
    const name =
      typeof dev.export === "string"
        ? dev.export.replace(/_createServerFn_handler$/, "")
        : undefined;
    if (manifest.functions.some((item) => item.name === name)) return name;
  } catch {
    /* An unknown ID must remain unknown. */
  }
  return undefined;
}
export async function decodeKabiroResponse<T>(response: Response): Promise<T | undefined> {
  const value = await decodeNativeResponse<{ result?: T; error?: unknown }>(response);
  if (value?.error) throw value.error;
  return value?.result;
}

export async function kabiroFunctionMatcher(name: string) {
  const entry: typeof import("../../apps/kabiro/src/start-server") = await import(
    pathToFileURL(resolve(kabiroBuildDirectory(), "server/entry.js")).href
  );
  const manifest = compiledManifest(entry);
  if (!manifest.functions.some((fn) => fn.name === name))
    throw new Error(`Compiled Kabiro function is missing: ${name}`);
  return (url: URL) => functionName(url, manifest) === name;
}

export async function kabiroFunctionMatches(url: string, name: string) {
  return (await kabiroFunctionMatcher(name))(new URL(url));
}

export async function kabiroFunctionRequestMatcher(names: readonly string[]) {
  const matchers = await Promise.all(
    names.map(async (name) => ({ name, matches: await kabiroFunctionMatcher(name) })),
  );
  return (request: Pick<BrowserRequest, "method" | "url">) => {
    if (request.method() !== "POST") return undefined;
    const url = new URL(request.url());
    if (!/^\/_server\/data\/[^/]+$/.test(url.pathname)) return undefined;
    return matchers.find((item) => item.matches(url))?.name;
  };
}

/** Service doubles do not write durable read versions. Wake existing read observers explicitly. */
export async function wakeKabiroReads(page: Page) {
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
}
