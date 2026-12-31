import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { kubectl, localBaseURL, run } from "../kabiro/local-kube";

const BASE_URL = localBaseURL;
const BASE_HOST = new URL(BASE_URL).hostname;
const SKIP_LLM = process.env["KABIRO_SMOKE_SKIP_LLM"] === "1";

async function kexec(args: string[]): Promise<string> {
  return (await kubectl(args, { captureStderr: true })).stdout;
}

async function getSecretField(secretName: string, key: string): Promise<string> {
  const b64 = await kexec([
    "get",
    "secret",
    secretName,
    "-o",
    `jsonpath={.data.${key.replaceAll(".", "\\.")}}`,
  ]);
  return Buffer.from(b64, "base64").toString("utf8");
}

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

async function timed<T>(label: string, fn: () => Promise<T>): Promise<T> {
  const start = performance.now();
  const out = await fn();
  const secs = ((performance.now() - start) / 1000).toFixed(1);
  console.log(`✓ ${label} (${secs}s)`);
  return out;
}

class KabiroClient {
  cookie = "";

  async signIn(email: string, password: string) {
    const res = await fetch(`${BASE_URL}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE_URL },
      body: JSON.stringify({ email, password }),
    });
    assert(res.ok, `Sign-in failed: ${res.status} ${await res.text()}`);
    const setCookies = res.headers.getSetCookie?.() ?? [];
    this.cookie = setCookies.map((c) => c.split(";")[0]).join("; ");
    assert(this.cookie.length > 0, "No session cookie received");
  }

  async rpc<T = unknown>(name: string, input?: unknown): Promise<T> {
    const res = await fetch(`${BASE_URL}/_rpc/${name}`, {
      method: "POST",
      headers: {
        ...(input !== undefined ? { "content-type": "application/json" } : {}),
        origin: BASE_URL,
        cookie: this.cookie,
      },
      ...(input !== undefined ? { body: JSON.stringify(input) } : {}),
    });
    const text = await res.text();
    if (!res.ok) {
      const err = new Error(`RPC ${name} failed (${res.status}): ${text}`) as Error & {
        status: number;
        body: string;
      };
      err.status = res.status;
      err.body = text;
      throw err;
    }
    if (!text) return undefined as T;
    const parsed = JSON.parse(text) as { result?: T };
    return parsed.result as T;
  }

  api(path: string, init?: RequestInit): Promise<Response> {
    return fetch(`${BASE_URL}${path}`, {
      ...init,
      headers: {
        origin: BASE_URL,
        cookie: this.cookie,
        ...(init?.headers ?? {}),
      },
    });
  }
}

async function testLspHandshake(
  client: KabiroClient,
  wsID: string,
  lang: string,
  symbolDoc?: { path: string; text: string },
): Promise<string> {
  const url = `${BASE_URL.replace(/^http/, "ws")}/api/workspaces/${wsID}/runtime/language/${lang}`;
  return new Promise((resolve, reject) => {
    let capsCount = 0;
    const timer = setTimeout(() => {
      try {
        ws.close();
      } catch {}
      reject(new Error(`LSP ${lang} initialize timeout`));
    }, 20_000);
    const ws = new WebSocket(url, {
      headers: { Cookie: client.cookie, Origin: BASE_URL },
    } as unknown as string[]);
    ws.onopen = () => {
      ws.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            capabilities: {
              textDocument: { completion: { completionItem: { snippetSupport: true } } },
              workspace: { symbol: {} },
            },
          },
        }),
      );
    };
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as {
          id?: number;
          result?: { capabilities?: Record<string, unknown> } | unknown[];
          error?: { message?: string };
        };
        if (msg.id === 1) {
          if (msg.error) {
            clearTimeout(timer);
            ws.close();
            return reject(new Error(`LSP ${lang} error: ${msg.error.message}`));
          }
          const caps = (msg.result as { capabilities?: Record<string, unknown> } | undefined)
            ?.capabilities;
          assert(caps, `LSP ${lang} returned no capabilities`);
          capsCount = Object.keys(caps).length;
          if (!symbolDoc) {
            clearTimeout(timer);
            ws.close();
            return resolve(`${capsCount} caps`);
          }
          ws.send(JSON.stringify({ jsonrpc: "2.0", method: "initialized", params: {} }));
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              method: "textDocument/didOpen",
              params: {
                textDocument: {
                  uri: `kabiro-workspace://${wsID}/${symbolDoc.path}`,
                  languageId: lang,
                  version: 1,
                  text: symbolDoc.text,
                },
              },
            }),
          );
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 2,
              method: "workspace/symbol",
              params: { query: "" },
            }),
          );
        } else if (msg.id === 2) {
          clearTimeout(timer);
          ws.close();
          if (msg.error)
            return reject(new Error(`LSP ${lang} workspace/symbol: ${msg.error.message}`));
          assert(
            Array.isArray(msg.result) || msg.result === null,
            `LSP ${lang} workspace/symbol returned unexpected shape: ${JSON.stringify(msg.result)}`,
          );
          const count = Array.isArray(msg.result) ? msg.result.length : 0;
          resolve(`${capsCount} caps, workspace/symbol ok (${count})`);
        }
      } catch {}
    };
    ws.onerror = (ev) => {
      clearTimeout(timer);
      reject(new Error(`LSP ${lang} WS error: ${String(ev)}`));
    };
    ws.onclose = (ev) => {
      if (ev.code !== 1000 && ev.code !== 1005) {
        clearTimeout(timer);
        reject(new Error(`LSP ${lang} WS closed early: code=${ev.code} reason=${ev.reason}`));
      }
    };
  });
}

async function runInTerminal(
  client: KabiroClient,
  wsID: string,
  cmd: string,
  waitPattern: RegExp,
  timeoutMs = 25_000,
): Promise<string> {
  const termID = crypto.randomUUID().replaceAll("-", "");
  const url = `${BASE_URL.replace(/^http/, "ws")}/api/workspaces/${wsID}/runtime/terminal/${termID}`;
  return new Promise((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => {
      try {
        ws.close();
      } catch {}
      reject(new Error(`Terminal timeout waiting for ${waitPattern}. Output:\n${buf}`));
    }, timeoutMs);
    const ws = new WebSocket(url, {
      headers: { Cookie: client.cookie, Origin: BASE_URL },
    } as unknown as string[]);
    ws.binaryType = "arraybuffer";
    ws.onopen = () => {
      ws.send(JSON.stringify({ type: "resize", columns: 140, rows: 35 }));
      setTimeout(() => {
        ws.send(new TextEncoder().encode(`${cmd}\r`));
      }, 400);
    };
    ws.onmessage = (ev) => {
      buf +=
        typeof ev.data === "string"
          ? ev.data
          : new TextDecoder().decode(new Uint8Array(ev.data as ArrayBuffer));
      if (new RegExp(`(?:\\r|\\n)${waitPattern.source}(?:\\r|\\n)`).test(buf)) {
        clearTimeout(timer);
        setTimeout(() => {
          try {
            ws.close();
          } catch {}
          void client
            .api(`/api/workspaces/${wsID}/runtime/terminals/${termID}`, { method: "DELETE" })
            .catch(() => {});
          resolve(buf);
        }, 120);
      }
    };
    ws.onerror = (ev) => {
      clearTimeout(timer);
      reject(new Error(`Terminal WS error: ${String(ev)}`));
    };
  });
}

type RuntimeContextSnapshot = {
  state: string;
  availableLanguages?: string[];
  adHocPorts?: number[];
  failure?: string;
};

async function waitWorkspaceReady(
  client: KabiroClient,
  wsID: string,
): Promise<RuntimeContextSnapshot> {
  let runtimeCtx: RuntimeContextSnapshot | null = null;
  for (let i = 0; i < 90; i++) {
    const r = await client.api(`/api/workspaces/${wsID}/runtime`);
    if (r.ok) {
      const next = (await r.json()) as RuntimeContextSnapshot;
      runtimeCtx = next;
      if (next.state === "ready") return next;
      if (next.state === "failed") throw new Error(`Workspace ${wsID} failed: ${next.failure}`);
    }
    await Bun.sleep(1_500);
  }
  throw new Error(`Workspace ${wsID} did not become ready: ${JSON.stringify(runtimeCtx)}`);
}

async function waitPersonalTurnDone(client: KabiroClient, wsID: string, sessionId: string) {
  for (let i = 0; i < 60; i++) {
    const view = await client.rpc<{
      state: string;
      lastError: string | null;
      contextTokens?: number | null;
      messages: Array<{ role: string; text: string }>;
    }>("getPersonalCodingView", { workspaceId: wsID, options: { sessionId } });
    if (view.state === "idle") return view;
    if (view.state === "failed") throw new Error(`Personal coding turn failed: ${view.lastError}`);
    await Bun.sleep(1_500);
  }
  throw new Error("Personal coding turn timed out");
}

async function generateTempSSHKey(): Promise<{ dir: string; privPath: string; pubKey: string }> {
  const dir = mkdtempSync(join(tmpdir(), "kabiro-ssh-smoke-"));
  const privPath = join(dir, "id_ed25519");
  await run(["ssh-keygen", "-t", "ed25519", "-N", "", "-C", "kabiro-smoke", "-f", privPath], {
    captureStderr: true,
  });
  const pubKey = readFileSync(`${privPath}.pub`, "utf8").trim();
  return { dir, privPath, pubKey };
}

async function ensureCompanionProject(client: KabiroClient): Promise<{ id: string; slug: string }> {
  const projects = (
    await client.rpc<{ projects: Array<{ id: string; slug: string }> }>("getPlanningProjects")
  ).projects;
  let companionTarget = projects.find((p) => p.slug === "smoke-app") ?? projects[0];
  if (!companionTarget) {
    const created = await client.rpc<{ projectID: string; slug: string }>("createSetupProject", {
      kind: "starter",
      name: "Smoke App",
      slug: "smoke-app",
    });
    companionTarget = { id: created.projectID, slug: created.slug };
  }

  let proj =
    process.env["KABIRO_SMOKE_FRESH"] === "1"
      ? undefined
      : projects.findLast((p) => p.slug.startsWith("ade-smoke-"));
  if (!proj) {
    const slug = `ade-smoke-${crypto.randomUUID().slice(0, 6)}`;
    const created = await client.rpc<{ projectID: string; slug: string }>("createSetupProject", {
      kind: "starter",
      name: `ADE Smoke ${slug.slice(-6)}`,
      slug,
    });
    proj = { id: created.projectID, slug: created.slug };
  }

  const forgeTokens = JSON.parse(
    await getSecretField("kabiro-bootstrap-state", "forgejo-tokens.json"),
  ) as { mutation?: string | { token?: string } };
  const forgeToken =
    typeof forgeTokens.mutation === "string"
      ? forgeTokens.mutation
      : (forgeTokens.mutation?.token ?? "");
  assert(forgeToken, "Could not locate Forgejo mutation token in bootstrap state");
  const repoApi = `https://git.${BASE_HOST}/api/v1/repos/kabiro-mutation/${proj.slug}`;
  const sysUrl = `${repoApi}/contents/.kabiro/system.json`;
  const forgeHdr = { Authorization: `token ${forgeToken}`, "Content-Type": "application/json" };
  const getRes = await fetch(sysUrl, { headers: forgeHdr });
  const getText = await getRes.text();
  assert(getRes.ok, `Forgejo get system.json failed: ${getRes.status} ${getText}`);
  const file = JSON.parse(getText) as { content: string; sha: string };
  const sysJson = JSON.parse(Buffer.from(file.content, "base64").toString("utf8")) as Record<
    string,
    unknown
  >;
  if (!Array.isArray(sysJson["companionRepos"]) || sysJson["companionRepos"].length === 0) {
    sysJson["companionRepos"] = [
      { alias: "smoke", projectSlug: companionTarget.slug, readOnly: true },
    ];
    const br = `companion-${crypto.randomUUID().slice(0, 6)}`;
    const putRes = await fetch(sysUrl, {
      method: "PUT",
      headers: forgeHdr,
      body: JSON.stringify({
        message: "test: declare companionRepo for smoke",
        content: Buffer.from(`${JSON.stringify(sysJson, null, 2)}\n`).toString("base64"),
        sha: file.sha,
        branch: "main",
        new_branch: br,
      }),
    });
    assert(putRes.ok, `Forgejo put failed: ${putRes.status} ${await putRes.text()}`);
    const prRes = await fetch(`${repoApi}/pulls`, {
      method: "POST",
      headers: forgeHdr,
      body: JSON.stringify({ title: "Add smoke companionRepo", head: br, base: "main" }),
    });
    const prText = await prRes.text();
    assert(prRes.ok, `Forgejo PR failed: ${prRes.status} ${prText}`);
    const pr = JSON.parse(prText) as { number: number };
    const mergeRes = await fetch(`${repoApi}/pulls/${pr.number}/merge`, {
      method: "POST",
      headers: forgeHdr,
      body: JSON.stringify({ Do: "merge", force_merge: true }),
    });
    assert(mergeRes.ok, `Forgejo merge failed: ${mergeRes.status} ${await mergeRes.text()}`);
  }
  return proj;
}

type ControlPlaneHandles = {
  sshKey: { dir: string; privPath: string; pubKey: string };
  addedKeyId?: string | undefined;
};

async function verifyControlPlane(
  client: KabiroClient,
  handles: ControlPlaneHandles,
): Promise<void> {
  const results = await Promise.allSettled([
    // 1. Models (subagent role) & Usage (xlarge tier + monthlyTokens) — always restore baseline
    timed("Control plane: Models (subagent) & Usage (xlarge + monthlyTokens)", async () => {
      const ms = await client.rpc<{
        settings: { models: string[] };
        data: {
          connections: Array<{ connectionID: string }>;
          roles: Array<{
            role: string;
            active?: {
              connectionID?: string | null;
              modelId?: string | null;
              reasoningEffort?: string | null;
            } | null;
          }>;
        };
      }>("getModelSettings");
      const connID = ms.data.connections[0]?.connectionID;
      if (!connID) {
        if (!SKIP_LLM) assert(connID, "No model connection configured");
      } else {
        const prevSubagent = ms.data.roles.find((r) => r.role === "subagent");
        assert(prevSubagent, "subagent role missing");
        const prevActive = prevSubagent.active;
        const chosen =
          prevActive?.modelId ??
          ms.data.roles.find((r) => r.role === "planning")?.active?.modelId ??
          ms.data.roles.find((r) => r.role === "build")?.active?.modelId ??
          ms.settings.models[0];
        assert(chosen, "No approved models configured");
        try {
          await client.rpc("selectModelRole", {
            role: "subagent",
            connectionID: prevActive?.connectionID ?? connID,
            modelId: chosen,
            reasoningEffort: "low",
          });
        } finally {
          if (prevActive?.connectionID && prevActive.modelId) {
            await client
              .rpc("selectModelRole", {
                role: "subagent",
                connectionID: prevActive.connectionID,
                modelId: prevActive.modelId,
                ...(prevActive.reasoningEffort
                  ? { reasoningEffort: prevActive.reasoningEffort }
                  : {}),
              })
              .catch(() => {});
          }
        }
      }

      const before = await client.rpc<{
        kabiro: {
          computeTier: string;
          sandboxes: number | null;
          egressHosts: string[];
          monthlyTokens: number | null;
        };
        timezone: string;
      }>("getUsage", { projectId: null });
      try {
        await client.rpc("saveUsage", {
          projectId: null,
          input: {
            policy: {
              computeTier: "xlarge",
              sandboxes: before.kabiro.sandboxes,
              egressHosts: before.kabiro.egressHosts,
              monthlyTokens: 500_000_000,
            },
            timezone: before.timezone,
          },
        });
        const after = await client.rpc<{
          kabiro: { computeTier: string; monthlyTokens: number | null };
        }>("getUsage", { projectId: null });
        assert(
          after.kabiro.computeTier === "xlarge" && after.kabiro.monthlyTokens === 500_000_000,
          "Usage save mismatch",
        );
      } finally {
        await client
          .rpc("saveUsage", {
            projectId: null,
            input: {
              policy: {
                computeTier: before.kabiro.computeTier,
                sandboxes: before.kabiro.sandboxes,
                egressHosts: before.kabiro.egressHosts,
                monthlyTokens: before.kabiro.monthlyTokens,
              },
              timezone: before.timezone,
            },
          })
          .catch(() => {});
      }
    }),

    // 2. Lean MCP CRUD + OpenBao Secret Isolation + SSRF rejection + 3:2 cover art
    timed("Control plane: MCP CRUD, OpenBao secrets, 3:2 cover & SSRF block", async () => {
      const id = crypto.randomUUID();
      try {
        await client.rpc("saveMCPDefinition", {
          libraryId: id,
          scope: "system",
          content: {
            key: `smoke-mcp-${id.slice(0, 6)}`,
            name: "Live Smoke MCP",
            description: "Cluster verification MCP",
            provider: "sentry",
            endpoint: "https://mcp.sentry.dev/mcp",
            roles: ["planning", "build"],
            authType: "bearer",
          },
          secret: "smoke-secret-never-leak-999",
        });
        const lib = await client.rpc<{
          entries: Array<{
            id: string;
            hasSecret: boolean;
            cover: string;
            current: { content: Record<string, unknown> };
          }>;
        }>("getMCPLibrary");
        const saved = lib.entries.find((e) => e.id === id);
        assert(saved?.hasSecret === true && saved.cover === "/art/mcp/sentry.webp", "MCP mismatch");
        assert(
          !JSON.stringify(saved).includes("smoke-secret-never-leak") &&
            !("secretKey" in saved.current.content),
          "MCP secret leaked into API response",
        );
        // Verify private loopback endpoint is rejected with a validation/SSRF error (400/422)
        let ssrfBlocked = false;
        try {
          await client.rpc("saveMCPDefinition", {
            libraryId: crypto.randomUUID(),
            scope: "system",
            content: {
              key: "ssrf-probe",
              name: "SSRF Probe",
              description: "Should be blocked",
              provider: "custom",
              endpoint: "http://127.0.0.1:8200/v1/sys/health",
              roles: ["build"],
              authType: "none",
            },
          });
        } catch (e) {
          const err = e as { status?: number; body?: string; message?: string };
          const text = `${err.body ?? ""} ${err.message ?? ""}`;
          ssrfBlocked =
            (err.status === 400 || err.status === 422) &&
            /https|private|loopback|host|endpoint|address|url|invalid/i.test(text);
        }
        assert(ssrfBlocked, "SSRF private endpoint was NOT rejected with validation error!");
      } finally {
        await client.rpc("deleteMCPDefinition", { libraryId: id }).catch(() => {});
      }
    }),

    // 3. Skills Library read + scope toggle round-trip (always restored in finally)
    timed("Control plane: Skills Library read & scope choice round-trip", async () => {
      const list = await client.rpc<{
        entries: Array<{
          id: string;
          current: { content: { roles: Array<"planning" | "build"> } };
        }>;
        choices: Array<{ libraryId: string; scope: string; role: string; state: string }>;
      }>("getSkillLibrary", {});
      assert(list.entries.length > 0, "Expected starter skills in library");
      const first = list.entries[0];
      assert(first, "First skill entry missing");
      const role = first.current.content.roles[0] ?? "build";
      const prev =
        list.choices.find(
          (c) => c.libraryId === first.id && c.scope === "system" && c.role === role,
        )?.state ?? "inherit";
      const toggled = prev === "disable" ? "enable" : "disable";
      try {
        await client.rpc("saveSkillChoice", {
          libraryId: first.id,
          scope: "system",
          role,
          state: toggled,
        });
      } finally {
        await client
          .rpc("saveSkillChoice", {
            libraryId: first.id,
            scope: "system",
            role,
            state: prev,
          })
          .catch(() => {});
      }
    }),

    // 4. SSH Key CRUD (invalid rejected, valid added, duplicate rejected)
    timed("Control plane: SSH Key validation & CRUD", async () => {
      let invalidRejected = false;
      try {
        await client.rpc("addSSHKey", { title: "bad", publicKey: "not-an-ssh-key" });
      } catch (e) {
        const err = e as { status?: number };
        invalidRejected = err.status === 400 || err.status === 422;
      }
      assert(invalidRejected, "Invalid SSH key was not rejected");
      const added = await client.rpc<{ id: string }>("addSSHKey", {
        title: "live-cluster-smoke",
        publicKey: handles.sshKey.pubKey,
      });
      handles.addedKeyId = added.id;
      let dupRejected = false;
      try {
        await client.rpc("addSSHKey", {
          title: "live-cluster-smoke-dup",
          publicKey: handles.sshKey.pubKey,
        });
      } catch (e) {
        const err = e as { status?: number };
        dupRejected = err.status === 409 || err.status === 400;
      }
      assert(dupRejected, "Duplicate SSH key was not rejected");
    }),
  ]);

  const rejected = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
  if (rejected) throw rejected.reason;
}

async function main() {
  const overallStart = performance.now();
  const client = new KabiroClient();
  const adminPassword = await getSecretField("kabiro-credentials", "admin-password");
  await client.signIn(
    process.env["KABIRO_ADMIN_EMAIL"]?.trim() || `admin@${BASE_HOST}`,
    adminPassword,
  );
  console.log(`✓ Signed in to live cluster ${BASE_URL}`);

  const startedAt = new Date().toISOString();

  // Pause lingering running workspaces so single-node local Substrate worker stays fast & clean
  const existingWs = await client.rpc<Array<{ id: string; state: string }>>("listWorkspaces", {
    projectId: null,
  });
  const activeWs = existingWs.filter((w) => w.state === "ready" || w.state === "starting");
  await Promise.all(activeWs.map((w) => client.rpc("pauseWorkspace", w.id).catch(() => {})));

  const cp: ControlPlaneHandles = { sshKey: await generateTempSSHKey() };
  let wsID: string | undefined;
  try {
    const phase1 = await Promise.allSettled([
      verifyControlPlane(client, cp),
      ensureCompanionProject(client),
    ]);
    if (phase1[0].status === "rejected") throw phase1[0].reason;
    if (phase1[1].status === "rejected") throw phase1[1].reason;
    const project = phase1[1].value;
    const runtimeCtx = await timed(`Wake Substrate Actor for ${project.slug}`, async () => {
      const src = await client.rpc<{ workspaceID: string }>("ensurePersonalSource", project.id);
      wsID = src.workspaceID;
      await client.rpc("startPersonalWorkspace", project.id);
      return waitWorkspaceReady(client, wsID);
    });
    assert(wsID, "Workspace ID missing");
    const activeWsID = wsID;

    assert(
      !(runtimeCtx.adHocPorts ?? []).includes(5432),
      `Postgres sidecar port 5432 leaked into adHocPorts: ${JSON.stringify(runtimeCtx.adHocPorts)}`,
    );
    const expectedBundled = [
      "typescript",
      "python",
      "json",
      "html",
      "css",
      "yaml",
      "shell",
      "vue",
      "svelte",
      "astro",
    ];
    for (const lang of expectedBundled) {
      assert(runtimeCtx.availableLanguages?.includes(lang), `Missing bundled LSP: ${lang}`);
    }

    await Promise.all([
      timed("Runtime: All 10 bundled LSP WS handshakes + workspace/symbol", async () => {
        const filesRes = await client.api(`/api/workspaces/${activeWsID}/source/files`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        });
        const filesJson = filesRes.ok
          ? ((await filesRes.json()) as { files?: string[] })
          : { files: [] };
        const tsFile = (filesJson.files ?? []).find((f) => /\.(?:ts|tsx)$/.test(f));
        let tsDoc: { path: string; text: string } | undefined;
        if (tsFile) {
          const r = await client.api(`/api/workspaces/${activeWsID}/source/read`, {
            method: "POST",
            headers: { "x-kabiro-source-path": encodeURIComponent(tsFile) },
          });
          if (r.ok) tsDoc = { path: tsFile, text: await r.text() };
        }
        const results: Array<{ lang: string; res: string }> = [];
        for (let i = 0; i < expectedBundled.length; i += 3) {
          const batch = expectedBundled.slice(i, i + 3);
          const batchRes = await Promise.all(
            batch.map(async (lang) => ({
              lang,
              res: await testLspHandshake(
                client,
                activeWsID,
                lang,
                lang === "typescript" ? tsDoc : undefined,
              ),
            })),
          );
          results.push(...batchRes);
        }
        console.log(`    LSPs: ${results.map((r) => `${r.lang}(${r.res})`).join(", ")}`);
      }),

      // Companion repos read-only Source API (@repos) + strict 403 write block + scrubbed origin
      timed(
        "Runtime: Companion Repos (@repos read-only + 403 write + scrubbed origin)",
        async () => {
          const listRes = await client.api(`/api/workspaces/${activeWsID}/source/list`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ path: "@repos" }),
          });
          const listText = await listRes.text();
          assert(listRes.ok, `source/list @repos failed: ${listRes.status} ${listText}`);
          const listJson = JSON.parse(listText) as Array<{ name: string; kind: string }>;
          assert(
            Array.isArray(listJson) &&
              listJson.some((e) => e.name === "smoke" && e.kind === "directory"),
            `Companion 'smoke' missing from @repos: ${JSON.stringify(listJson)}`,
          );

          const readRes = await client.api(`/api/workspaces/${activeWsID}/source/read`, {
            method: "POST",
            headers: { "x-kabiro-source-path": encodeURIComponent("@repos/smoke/package.json") },
          });
          assert(readRes.ok, `source/read @repos/smoke/package.json failed: ${readRes.status}`);
          const pkgText = await readRes.text();
          assert(pkgText.includes('"name"'), "Unexpected companion package.json content");

          const writeRes = await client.api(`/api/workspaces/${activeWsID}/source/write`, {
            method: "POST",
            headers: { "x-kabiro-source-path": encodeURIComponent("@repos/smoke/blocked.txt") },
            body: "should fail",
          });
          assert(writeRes.status === 403, `Expected 403 writing to @repos, got ${writeRes.status}`);

          const originOut = await runInTerminal(
            client,
            activeWsID,
            "git -C /workspace/repos/smoke remote get-url origin && echo ORIGIN_SCRUB_OK",
            /ORIGIN_SCRUB_OK/,
          );
          assert(
            !originOut.includes("/internal/runtime-source/"),
            `Capability URL leaked in companion .git/config: ${originOut}`,
          );
        },
      ),

      // Real Linux /proc/net/tcp Ad-Hoc Port Forwarding
      timed("Runtime: Real Linux /proc/net/tcp Ad-hoc Port Forwarding", async () => {
        const pTermID = crypto.randomUUID().replaceAll("-", "");
        const pWs = new WebSocket(
          `${BASE_URL.replace(/^http/, "ws")}/api/workspaces/${activeWsID}/runtime/terminal/${pTermID}`,
          { headers: { Cookie: client.cookie, Origin: BASE_URL } } as unknown as string[],
        );
        pWs.binaryType = "arraybuffer";
        try {
          await new Promise<void>((resolve, reject) => {
            let out = "";
            const t = setTimeout(
              () => reject(new Error(`Port 5179 start timeout. Out: ${out}`)),
              20_000,
            );
            pWs.onopen = () => {
              pWs.send(JSON.stringify({ type: "resize", columns: 140, rows: 35 }));
              setTimeout(() => {
                pWs.send(
                  new TextEncoder().encode(
                    `node -e 'require("http").createServer((_,res)=>res.end("LIVE_ADHOC_PORT_5179_OK")).listen(5179,"127.0.0.1",()=>console.log("PORT_5179_LISTENING"))'\r`,
                  ),
                );
              }, 400);
            };
            pWs.onmessage = (ev) => {
              out +=
                typeof ev.data === "string"
                  ? ev.data
                  : new TextDecoder().decode(new Uint8Array(ev.data as ArrayBuffer));
              if ((out.match(/PORT_5179_LISTENING/g)?.length ?? 0) >= 2) {
                clearTimeout(t);
                resolve();
              }
            };
            pWs.onerror = (ev) => {
              clearTimeout(t);
              reject(new Error(`Port terminal WS error: ${String(ev)}`));
            };
          });

          let discovered = false;
          for (let i = 0; i < 15; i++) {
            const life = await client.rpc<{
              previews?: Array<{ channel: string; port?: number }>;
            }>("getProjectLifecycle", project.id);
            if (life.previews?.some((p) => p.channel === "app-port-5179" && p.port === 5179)) {
              discovered = true;
              break;
            }
            await Bun.sleep(1_000);
          }
          assert(discovered, "Ad-hoc port 5179 not discovered in previews");

          const grant = await client.api(
            `/api/runtime-access?path=${encodeURIComponent(`/runtime/${activeWsID}/preview/app-port-5179/`)}`,
            { redirect: "manual" },
          );
          assert(grant.status === 302 || grant.status === 303, `Grant failed: ${grant.status}`);
          const loc = grant.headers.get("location");
          if (!loc?.includes(".runtime."))
            throw new Error(`ASSERTION FAILED: Unexpected preview redirect: ${loc}`);
          const hop1 = await fetch(loc, { redirect: "manual" });
          const pCookies = (hop1.headers.getSetCookie?.() ?? [])
            .map((c) => c.split(";")[0])
            .join("; ");
          const hop1Loc = hop1.headers.get("location");
          const hop2 = hop1Loc ? new URL(hop1Loc, loc).href : loc;
          const pageRes = await fetch(hop2, { headers: pCookies ? { cookie: pCookies } : {} });
          const body = await pageRes.text();
          assert(
            pageRes.status === 200 && body === "LIVE_ADHOC_PORT_5179_OK",
            `Ad-hoc preview failed: ${pageRes.status} ${body}`,
          );

          const blocked = await client.api(
            `/api/runtime-access?path=${encodeURIComponent(`/runtime/${activeWsID}/preview/app-port-4096/`)}`,
            { redirect: "manual" },
          );
          assert(
            blocked.status === 403 || blocked.status === 404,
            `Reserved internal port 4096 was not blocked: ${blocked.status}`,
          );
        } finally {
          try {
            pWs.send(new TextEncoder().encode("\x03"));
          } catch {}
          await Bun.sleep(250);
          try {
            pWs.close();
          } catch {}
          await client
            .api(`/api/workspaces/${activeWsID}/runtime/terminals/${pTermID}`, { method: "DELETE" })
            .catch(() => {});
        }

        let gone = false;
        for (let i = 0; i < 15; i++) {
          const life = await client.rpc<{ previews?: Array<{ channel: string }> }>(
            "getProjectLifecycle",
            project.id,
          );
          if (!life.previews?.some((p) => p.channel === "app-port-5179")) {
            gone = true;
            break;
          }
          await Bun.sleep(1_000);
        }
        assert(gone, "Closed port 5179 stayed in previews");
      }),

      // Real SSH Gateway E2E exec into Substrate Actor
      timed("Runtime: Real SSH Gateway E2E exec into Substrate Actor", async () => {
        const sshInfo = await client.rpc<{ enabled: boolean; host: string; port: number }>(
          "getSSHGatewayInfo",
        );
        assert(sshInfo.enabled, "SSH gateway is disabled");
        const sshOut = (
          await run(
            [
              "ssh",
              "-o",
              "BatchMode=yes",
              "-o",
              "StrictHostKeyChecking=no",
              "-o",
              "UserKnownHostsFile=/dev/null",
              "-o",
              "ConnectTimeout=10",
              "-i",
              cp.sshKey.privPath,
              "-p",
              String(sshInfo.port),
              `ws-${activeWsID}@${sshInfo.host}`,
              "echo SSH_LIVE_OK && pwd",
            ],
            { captureStderr: true },
          )
        ).stdout;
        assert(sshOut.includes("SSH_LIVE_OK"), `Unexpected SSH exec output: ${sshOut}`);
      }),
    ]);

    await timed("Runtime: Personal Git diff numstat (+additions / -deletions)", async () => {
      const readRes = await client.api(`/api/workspaces/${activeWsID}/source/read`, {
        method: "POST",
        headers: { "x-kabiro-source-path": "package.json" },
      });
      assert(readRes.ok, "Could not read package.json for numstat check");
      const orig = await readRes.text();
      const version = readRes.headers.get("x-kabiro-source-version") ?? undefined;
      let mutatedVersion: string | undefined;
      try {
        const writeRes = await client.api(`/api/workspaces/${activeWsID}/source/write`, {
          method: "POST",
          headers: {
            "x-kabiro-source-path": "package.json",
            ...(version ? { "x-kabiro-source-version": version } : {}),
          },
          body: `${orig}\n`,
        });
        assert(writeRes.ok, `Write for numstat check failed: ${writeRes.status}`);
        const written = (await writeRes.json().catch(() => ({}))) as { version?: string };
        mutatedVersion =
          written.version ?? writeRes.headers.get("x-kabiro-source-version") ?? undefined;
        const statusRes = await client.api(`/api/workspaces/${activeWsID}/git/status`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        });
        assert(statusRes.ok, `git/status failed: ${statusRes.status}`);
        const status = (await statusRes.json()) as {
          files: Array<{ path: string; additions?: number; deletions?: number }>;
        };
        const entry = status.files.find((f) => f.path === "package.json");
        assert(
          entry && typeof entry.additions === "number" && entry.additions >= 1,
          `Expected numstat additions >= 1 on package.json, got ${JSON.stringify(entry)}`,
        );
        // Non-happy path: non-forced rebuild must fail closed (409) when uncommitted edits exist.
        const blockedRebuild = await client.api(`/api/workspaces/${activeWsID}/runtime/rebuild`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        });
        assert(
          blockedRebuild.status === 409,
          `Expected non-forced rebuild on dirty workspace to return 409, got ${blockedRebuild.status}`,
        );
      } finally {
        const restoreRes = await client.api(`/api/workspaces/${activeWsID}/source/write`, {
          method: "POST",
          headers: {
            "x-kabiro-source-path": "package.json",
            ...(mutatedVersion ? { "x-kabiro-source-version": mutatedVersion } : {}),
          },
          body: orig,
        });
        assert(
          restoreRes.ok,
          `Failed to restore package.json after numstat check: ${restoreRes.status}`,
        );
      }
    });

    if (!SKIP_LLM) {
      await timed(
        "Runtime: Unified OpenCode Plan/Build, Model Switch, Companion Repo & Quota",
        async () => {
          const ms = await client.rpc<{
            settings: { models: string[] };
            data: { roles: Array<{ role: string; active?: { modelId?: string | null } | null }> };
          }>("getModelSettings");
          const buildModel = ms.data.roles.find((r) => r.role === "build")?.active?.modelId;
          const subModel = ms.data.roles.find((r) => r.role === "subagent")?.active?.modelId;
          const planModel = ms.data.roles.find((r) => r.role === "planning")?.active?.modelId;
          const modelA = subModel || planModel || buildModel || ms.settings.models[0];
          const modelB = buildModel || planModel || modelA;
          assert(modelA, "No approved model available");

          const turn1 = await client.rpc<{ sessionId: string; availableModels: string[] }>(
            "sendPersonalCodingPrompt",
            {
              id: activeWsID,
              input: {
                text: "Reply with exactly one word: PONG. Do not edit any files.",
                mode: "plan",
                modelId: modelA,
              },
            },
          );
          assert(turn1.sessionId && turn1.availableModels.length > 0, "Invalid PersonalCodingView");
          const done1 = await waitPersonalTurnDone(client, activeWsID, turn1.sessionId);
          assert(
            done1.messages.some((m) => m.role === "assistant" && m.text.trim().length > 0),
            "Turn 1 returned no assistant reply",
          );

          await client.rpc("sendPersonalCodingPrompt", {
            id: activeWsID,
            input: {
              text: "Check if /workspace/repos/smoke/package.json exists and reply with YES or NO only. Do not edit any files.",
              mode: "build",
              sessionId: turn1.sessionId,
              modelId: modelB,
            },
          });
          const done2 = await waitPersonalTurnDone(client, activeWsID, turn1.sessionId);
          assert(
            done2.messages.some((m) => m.role === "assistant" && /YES/i.test(m.text)),
            "Turn 2 did not confirm /workspace/repos/smoke/package.json",
          );

          // Verify monthly token quota enforcement blocks when exceeded
          const usageBefore = await client.rpc<{
            kabiro: {
              computeTier: string;
              sandboxes: number | null;
              egressHosts: string[];
              monthlyTokens: number | null;
            };
            timezone: string;
          }>("getUsage", { projectId: null });
          try {
            await client.rpc("saveUsage", {
              projectId: null,
              input: {
                policy: { ...usageBefore.kabiro, monthlyTokens: 1 },
                timezone: usageBefore.timezone,
              },
            });
            let quotaBlocked = false;
            try {
              await client.rpc("sendPersonalCodingPrompt", {
                id: activeWsID,
                input: {
                  text: "Should be blocked by quota",
                  mode: "plan",
                  sessionId: turn1.sessionId,
                },
              });
            } catch (e) {
              const err = e as { status?: number; body?: string; message?: string };
              const text = `${err.body ?? ""} ${err.message ?? ""}`;
              quotaBlocked = err.status === 409 && /quota|monthly/i.test(text);
            }
            assert(quotaBlocked, "Monthly token quota did not block follow-up turn");
          } finally {
            await client.rpc("saveUsage", {
              projectId: null,
              input: { policy: usageBefore.kabiro, timezone: usageBefore.timezone },
            });
          }
        },
      );
    }

    await timed(
      "Runtime: Kaniko MCP self-build (Non-Happy Fast-Fail + Unix/Python Happy Path)",
      async () => {
        const readDf = await client.api(`/api/workspaces/${activeWsID}/source/read`, {
          method: "POST",
          headers: { "x-kabiro-source-path": encodeURIComponent(".kabiro/images/work/Dockerfile") },
        });
        const origDf = readDf.ok ? await readDf.text() : null;
        const pat = await client.rpc<{ id: string; token: string }>("createAccessToken", {
          name: `kaniko-smoke-${crypto.randomUUID().slice(0, 8)}`,
          scopes: ["kabiro:read", "kabiro:work"],
          expiresInDays: 1,
        });
        const callSetupMcp = async (args: Record<string, unknown>) => {
          const res = await fetch(`${BASE_URL}/api/mcp`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${pat.token}`,
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: { name: "setup", arguments: args },
            }),
            signal: AbortSignal.timeout(180_000),
          });
          const raw = await res.text();
          assert(res.ok, `MCP setup call failed: ${res.status} ${raw}`);
          const dataLine = raw
            .split("\n")
            .find((l) => l.startsWith("data: "))
            ?.slice(6);
          const payload = JSON.parse(dataLine ?? raw) as {
            result?: { content?: Array<{ text?: string }>; isError?: boolean };
          };
          assert(!payload.result?.isError, `MCP tool error: ${raw}`);
          const text = payload.result?.content?.[0]?.text ?? "";
          return JSON.parse(text) as Record<string, unknown>;
        };
        const writeDf = async (content: string) => {
          const cur = await client.api(`/api/workspaces/${activeWsID}/source/read`, {
            method: "POST",
            headers: {
              "x-kabiro-source-path": encodeURIComponent(".kabiro/images/work/Dockerfile"),
            },
          });
          const ver = cur.ok
            ? (cur.headers.get("x-kabiro-source-version") ?? undefined)
            : undefined;
          const wr = await client.api(`/api/workspaces/${activeWsID}/source/write`, {
            method: "POST",
            headers: {
              "x-kabiro-source-path": encodeURIComponent(".kabiro/images/work/Dockerfile"),
              ...(ver ? { "x-kabiro-source-version": ver } : {}),
            },
            body: content,
          });
          assert(wr.ok, `Failed to write Dockerfile: ${wr.status}`);
        };
        try {
          // 0. OCI digest resolver + web_search via MCP (project-authorized, rate/concurrency bounded!)
          const resolvedImg = await callSetupMcp({
            action: "resolve_image_digest",
            projectID: project.id,
            imageRef: "alpine:3.21",
          });
          assert(
            /^sha256:[a-f0-9]{64}$/.test(String(resolvedImg["digest"] ?? "")) &&
              String(resolvedImg["image"] ?? "").startsWith(
                "docker.io/library/alpine:3.21@sha256:",
              ),
            `Expected valid OCI digest resolution for alpine:3.21, got: ${JSON.stringify(resolvedImg)}`,
          );
          const webRes = await callSetupMcp({
            action: "web_search",
            projectID: project.id,
            query: "SolidJS reactive primitives documentation",
            numResults: 3,
          });
          assert(
            webRes["ok"] === true && String(webRes["results"] ?? "").length > 30,
            `Expected live web_search results (Exa or DuckDuckGo fallback), got: ${JSON.stringify(webRes)}`,
          );

          // 1. Non-happy path: broken Dockerfile must fast-fail with real Kaniko error logTail.
          await writeDf(
            [
              "FROM docker.io/library/alpine:3.21@sha256:a8560b36e8b8210634f77d9f7f9efd7ffa463e380b75e2e74aff4511df3ef88c",
              "RUN kabiro_nonexistent_cmd_xyz",
              "",
            ].join("\n"),
          );
          const tFail = performance.now();
          const bad = await callSetupMcp({
            action: "build_work_image",
            projectID: project.id,
            workspaceID: activeWsID,
          });
          const failElapsedS = (performance.now() - tFail) / 1000;
          assert(
            bad["ok"] === false &&
              typeof bad["exitCode"] === "number" &&
              bad["exitCode"] !== 0 &&
              String(bad["logTail"] ?? "").includes("kabiro_nonexistent_cmd_xyz"),
            `Expected Kaniko fast-fail with real logTail, got: ${JSON.stringify(bad)}`,
          );
          assert(
            failElapsedS < 45,
            `Kaniko fast-fail took too long (${failElapsedS.toFixed(1)}s — expected <45s)`,
          );

          // 2. Happy path: universal Unix/Python build on Alpine via HTTPS apk.
          await writeDf(
            [
              "FROM docker.io/library/alpine:3.21@sha256:a8560b36e8b8210634f77d9f7f9efd7ffa463e380b75e2e74aff4511df3ef88c",
              "RUN apk add --no-cache python3 && python3 --version",
              "",
            ].join("\n"),
          );
          const good = await callSetupMcp({
            action: "build_work_image",
            projectID: project.id,
            workspaceID: activeWsID,
          });
          assert(
            good["ok"] === true &&
              /^sha256:[a-f0-9]{64}$/.test(String(good["digest"] ?? "")) &&
              String(good["image"] ?? "").includes("@sha256:"),
            `Expected Kaniko Unix/Python build success with @sha256 digest, got: ${JSON.stringify(good)}`,
          );
        } finally {
          if (origDf !== null) await writeDf(origDf).catch(() => {});
          await client.rpc("revokeAccessToken", pat.id).catch(() => {});
        }
      },
    );

    const logs = await kexec(["logs", "deployment/kabiro", `--since-time=${startedAt}`]);
    const errorLines = logs
      .split("\n")
      .filter((l) => /\[kabiro\].*(?:failed|error|exception)|SQLSTATE/i.test(l));
    assert(
      errorLines.length === 0,
      `Kabiro pod logged ${errorLines.length} error(s) during smoke:\n${errorLines.join("\n")}`,
    );
    console.log("✓ Kabiro pod logs clean (0 errors during entire smoke run)");
  } finally {
    if (wsID) await client.rpc("pauseWorkspace", wsID).catch(() => {});
    if (cp.addedKeyId) await client.rpc("removeSSHKey", cp.addedKeyId).catch(() => {});
    rmSync(cp.sshKey.dir, { recursive: true, force: true });
  }

  const totalSecs = ((performance.now() - overallStart) / 1000).toFixed(1);
  console.log(`\nALL LIVE CLUSTER SMOKE CHECKS PASSED in ${totalSecs}s`);
}

await main();
