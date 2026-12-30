import { and, eq, isNull } from "drizzle-orm";
import type { DbExecutor } from "#db/client";
import { installationSetting, project, ticket } from "#db/schema";
import { insertInitialTicketIn } from "#db/ticket-authoring";
import {
  type GitHostingProvider,
  type GitImportHostsView,
  type ProjectImportProbeResult,
  type ProjectReadinessStage,
  type ProjectReadinessView,
  parseEnvironmentPaste,
  parseGitRepositoryURL,
  projectImportOrigins,
} from "#domain/project";
import { canonicalRequirementContent } from "#domain/requirement";
import {
  type RepositoryAdoptionReport,
  requiredConfiguration,
  validateAdoptionFiles,
} from "./configuration";
import { WORK_IMAGE_DOCKERFILE_PATH } from "./work-image";

const GIT_IMPORT_HOSTS_KEY = "git_import_hosts";
const PROJECT_SETUP_TICKET_PREFIX = "project_setup_ticket:";
const PROJECT_READINESS_CACHE_PREFIX = "project_readiness_cache:";
const FACTORY_SETUP_TICKET_TITLE = "Configure Kabiro Factory Readiness";
const MAX_PROBE_BYTES = 4_096;

export function gitImportAuthUsername(provider: GitHostingProvider): string | undefined {
  return provider === "bitbucket" ? "x-token-auth" : undefined;
}

function parseStoredOrigins(payload: Record<string, unknown> | undefined): string[] {
  const raw = Array.isArray(payload?.["origins"]) ? payload["origins"] : [];
  const valid: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !item.trim()) continue;
    try {
      const [origin] = projectImportOrigins(item);
      if (origin && !valid.includes(origin)) valid.push(origin);
    } catch {
      // Ignore malformed stored entries rather than breaking setup reads.
    }
  }
  return valid;
}

export async function loadGitImportHosts(
  db: DbExecutor,
  defaults: readonly string[],
): Promise<GitImportHostsView> {
  const [row] = await db
    .select({ payload: installationSetting.payload })
    .from(installationSetting)
    .where(eq(installationSetting.key, GIT_IMPORT_HOSTS_KEY))
    .limit(1);
  const custom = parseStoredOrigins(row?.payload).filter((o) => !defaults.includes(o));
  return {
    defaults: [...defaults],
    custom,
    allowed: [...new Set([...defaults, ...custom])],
  };
}

export async function saveCustomGitImportHosts(
  db: DbExecutor,
  userID: string,
  defaults: readonly string[],
  rawOrigins: readonly string[],
): Promise<GitImportHostsView> {
  const normalized = rawOrigins.length ? projectImportOrigins(rawOrigins.join(",")) : [];
  const custom = normalized.filter((o) => !defaults.includes(o));
  const now = new Date();
  await db
    .insert(installationSetting)
    .values({
      key: GIT_IMPORT_HOSTS_KEY,
      payload: { origins: custom },
      updatedBy: userID,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: installationSetting.key,
      set: { payload: { origins: custom }, updatedBy: userID, updatedAt: now },
    });
  return {
    defaults: [...defaults],
    custom,
    allowed: [...new Set([...defaults, ...custom])],
  };
}

async function readBoundedText(
  res: Response,
  limit = MAX_PROBE_BYTES,
): Promise<{ text: string; truncated: boolean }> {
  const reader = res.body?.getReader();
  if (!reader) return { text: "", truncated: false };
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  let truncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (bytes + value.byteLength > limit) {
        const remaining = Math.max(0, limit - bytes);
        if (remaining > 0) text += decoder.decode(value.subarray(0, remaining), { stream: true });
        truncated = true;
        await reader.cancel().catch(() => undefined);
        break;
      }
      bytes += value.byteLength;
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
  return { text: text + decoder.decode(), truncated };
}

function isGitUploadPackAdvertisement(contentType: string, body: string): boolean {
  if (/application\/x-git-upload-pack-advertisement/i.test(contentType)) return true;
  if (/^[0-9a-f]{4}# service=git-upload-pack(?:\r?\n)/i.test(body)) return true;
  if (/^[0-9a-f]{4}[0-9a-f]{40} /i.test(body)) return true;
  return false;
}

function parseDefaultBranchFromRefs(body: string): string | undefined {
  const match = body.match(/symref=HEAD:refs\/heads\/([^\s\0\n]+)/);
  return match?.[1]?.trim() || undefined;
}

function invalidRepositoryResponse(
  base: Omit<ProjectImportProbeResult, "status">,
  contentType: string,
  hasToken: boolean,
): ProjectImportProbeResult {
  const isHtml = /text\/html/i.test(contentType);
  return {
    ...base,
    status: !hasToken && isHtml ? "auth-required" : "unreachable",
    message:
      !hasToken && isHtml
        ? "This repository requires an access token."
        : "Server did not return a valid Git repository response. Check the URL and token.",
  };
}

export async function probeSmartHttpRepository(
  rawURL: string,
  allowedOrigins: readonly string[],
  importToken?: string,
  fetchFn: typeof fetch = fetch,
): Promise<ProjectImportProbeResult> {
  const parsed = parseGitRepositoryURL(rawURL);
  if (!parsed) {
    return {
      status: "unreachable",
      provider: "git",
      origin: "",
      normalizedURL: rawURL.trim(),
      tokenURL: null,
      suggestedName: "",
      suggestedSlug: "",
      message: "Enter a valid HTTPS Git repository URL without embedded credentials.",
    };
  }
  const base = {
    provider: parsed.provider,
    origin: parsed.origin,
    normalizedURL: parsed.normalizedURL,
    tokenURL: parsed.tokenURL,
    suggestedName: parsed.suggestedName,
    suggestedSlug: parsed.suggestedSlug,
  };
  if (!allowedOrigins.includes(parsed.origin)) {
    return {
      ...base,
      status: "host-not-allowed",
      message: `Host ${parsed.origin} is not on the approved Git import list yet.`,
    };
  }

  const probeBase = parsed.normalizedURL.replace(/\/+$/, "");
  const probeURL = `${probeBase}/info/refs?service=git-upload-pack`;
  const headers: Record<string, string> = {
    "User-Agent": "git/2.45.0",
    Accept: "application/x-git-upload-pack-advertisement, */*;q=0.8",
  };
  if (importToken) {
    const user = gitImportAuthUsername(parsed.provider) ?? "git";
    headers["Authorization"] = `Basic ${Buffer.from(`${user}:${importToken}`).toString("base64")}`;
  }

  const perform = async (target: string, depth: number): Promise<Response> => {
    const res = await fetchFn(target, {
      method: "GET",
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(8_000),
    });
    if (res.status >= 300 && res.status < 400 && depth < 2) {
      const loc = res.headers.get("location");
      if (loc) {
        const next = new URL(loc, target);
        if (next.origin === parsed.origin) {
          await res.body?.cancel().catch(() => undefined);
          return perform(next.toString(), depth + 1);
        }
      }
    }
    return res;
  };

  try {
    const res = await perform(probeURL, 0);
    if (res.ok) {
      const contentType = res.headers.get("content-type") ?? "";
      const { text } = await readBoundedText(res);
      if (!isGitUploadPackAdvertisement(contentType, text)) {
        return invalidRepositoryResponse(base, contentType, Boolean(importToken));
      }
      const defaultBranch = parseDefaultBranchFromRefs(text);
      return {
        ...base,
        status: importToken ? "authenticated" : "public",
        ...(defaultBranch ? { defaultBranch } : {}),
      };
    }
    await res.body?.cancel().catch(() => undefined);
    if (res.status === 401 || res.status === 403) {
      return {
        ...base,
        status: "auth-required",
        message: importToken
          ? "Authentication failed. Check the token scope and try again."
          : "This repository requires an access token.",
      };
    }
    if (res.status === 404) {
      return {
        ...base,
        status: importToken ? "not-found" : "auth-required",
        message: importToken
          ? "Repository not found or the token lacks read access."
          : "Private repository detected or URL not accessible without a token.",
      };
    }
    return {
      ...base,
      status: "unreachable",
      message: `Git server responded with status ${res.status}.`,
    };
  } catch {
    return {
      ...base,
      status: "unreachable",
      message: "Could not reach the Git server. Verify the URL and network access.",
    };
  }
}

export function readinessStageFor(
  report: RepositoryAdoptionReport,
  configErrors: readonly { path: string; message: string }[] = [],
): ProjectReadinessStage {
  const invalidPaths = new Set(configErrors.map((e) => e.path));
  const hasValidSystem =
    report.factoryFiles.present.includes(".kabiro/system.json") &&
    !invalidPaths.has(".kabiro/system.json");
  const hasValidWorkflow =
    report.factoryFiles.present.includes(".forgejo/workflows/kabiro-verification.yml") &&
    !invalidPaths.has(".forgejo/workflows/kabiro-verification.yml");
  if (hasValidSystem && hasValidWorkflow) return "factory-native";
  if (hasValidWorkflow) return "configured";
  return "planning";
}

type StoredSetupTicketRecord = {
  ticketID: string;
  startError?: string | undefined;
};

async function loadStoredSetupTicket(
  db: DbExecutor,
  projectID: string,
): Promise<StoredSetupTicketRecord | null> {
  const [row] = await db
    .select({ payload: installationSetting.payload })
    .from(installationSetting)
    .where(eq(installationSetting.key, `${PROJECT_SETUP_TICKET_PREFIX}${projectID}`))
    .limit(1);
  const ticketID = row?.payload?.["ticketID"];
  if (typeof ticketID !== "string" || !ticketID) return null;
  const startError =
    typeof row?.payload?.["startError"] === "string" ? row.payload["startError"] : undefined;
  return { ticketID, ...(startError ? { startError } : {}) };
}

export async function saveStoredSetupTicket(
  db: DbExecutor,
  projectID: string,
  userID: string,
  record: StoredSetupTicketRecord,
) {
  const now = new Date();
  await db
    .insert(installationSetting)
    .values({
      key: `${PROJECT_SETUP_TICKET_PREFIX}${projectID}`,
      payload: record,
      updatedBy: userID,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: installationSetting.key,
      set: { payload: record, updatedBy: userID, updatedAt: now },
    });
}

const RESERVED_ENV_NAMES = new Set(
  "PATH HOME USER LOGNAME TERM PWD TMPDIR LD_PRELOAD LD_LIBRARY_PATH BASH_ENV ENV SHELL IFS CDPATH ENV_SUPATH".split(
    " ",
  ),
);
const RESERVED_ENV_PREFIX_RE = /^(?:KABIRO_|KUBERNETES_|BAO_)/;
const PLACEHOLDER_VALUE_RE = /^(?:|your[_-].*|changeme|replace[_-].*|<.*>|\.\.\.)$/i;

function isUserConfigurableEnvName(name: string): boolean {
  return !RESERVED_ENV_PREFIX_RE.test(name) && !RESERVED_ENV_NAMES.has(name);
}

function collectEnvTemplateNames(contents: readonly string[]): string[] {
  const names = new Set<string>();
  const addEntry = (name: string, value: string) => {
    if (!isUserConfigurableEnvName(name)) return;
    if (!PLACEHOLDER_VALUE_RE.test(value.trim())) return;
    names.add(name);
  };
  for (const content of contents) {
    try {
      for (const entry of parseEnvironmentPaste(content)) addEntry(entry.name, entry.value);
    } catch {
      for (const line of content.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const m = trimmed.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
        if (!m?.[1]) continue;
        const rawVal = (m[2] ?? "").replace(/\s+#.*$/, "").replace(/^["']|["']$/g, "");
        addEntry(m[1], rawVal);
      }
    }
  }
  return [...names].sort().slice(0, 200);
}

type CachedReadinessSnapshot = {
  headSha: string;
  present: string[];
  missing: string[];
  configErrors: Array<{ path: string; message: string }>;
  envTemplates: string[];
  templateVarNames: string[];
  hasWorkDockerfile?: boolean | undefined;
  runtimes: string[];
  detectedLanguages: string[];
  recommendations: string[];
};

export async function loadCachedReadinessSnapshot(
  db: DbExecutor,
  projectID: string,
  headSha: string,
): Promise<CachedReadinessSnapshot | null> {
  const [row] = await db
    .select({ payload: installationSetting.payload })
    .from(installationSetting)
    .where(eq(installationSetting.key, `${PROJECT_READINESS_CACHE_PREFIX}${projectID}`))
    .limit(1);
  const p = row?.payload;
  if (!p || p["headSha"] !== headSha || !Array.isArray(p["present"])) return null;
  return p as unknown as CachedReadinessSnapshot;
}

export async function saveCachedReadinessSnapshot(
  db: DbExecutor,
  projectID: string,
  userID: string,
  snapshot: CachedReadinessSnapshot,
) {
  const now = new Date();
  await db
    .insert(installationSetting)
    .values({
      key: `${PROJECT_READINESS_CACHE_PREFIX}${projectID}`,
      payload: snapshot,
      updatedBy: userID,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: installationSetting.key,
      set: { payload: snapshot, updatedBy: userID, updatedAt: now },
    });
}

export async function inspectDirectFactoryFiles(
  headSha: string,
  readOptionalFile: (path: string) => Promise<string | null>,
): Promise<CachedReadinessSnapshot> {
  const [sysContent, wfContent, envExample, workDockerfile] = await Promise.all([
    readOptionalFile(".kabiro/system.json").catch(() => null),
    readOptionalFile(".forgejo/workflows/kabiro-verification.yml").catch(() => null),
    readOptionalFile(".env.example").catch(() => null),
    readOptionalFile(WORK_IMAGE_DOCKERFILE_PATH).catch(() => null),
  ]);
  const present: string[] = [];
  const missing: string[] = [];
  const toValidate: Array<{ path: string; content: string }> = [];
  for (const [path, content] of [
    [".kabiro/system.json", sysContent],
    [".forgejo/workflows/kabiro-verification.yml", wfContent],
  ] as const) {
    if (content !== null) {
      present.push(path);
      toValidate.push({ path, content });
    } else {
      missing.push(path);
    }
  }
  const configErrors = toValidate.length ? validateAdoptionFiles(toValidate).errors : [];
  const envTemplates = envExample !== null ? [".env.example"] : [];
  const templateVarNames = envExample !== null ? collectEnvTemplateNames([envExample]) : [];
  return {
    headSha,
    present,
    missing,
    configErrors,
    envTemplates,
    templateVarNames,
    hasWorkDockerfile: workDockerfile !== null,
    runtimes: [],
    detectedLanguages: [],
    recommendations: [],
  };
}

export async function buildReadinessViewFromSnapshot(
  db: DbExecutor,
  projectID: string,
  snapshot: CachedReadinessSnapshot,
  workImageBuildAvailable = false,
  workImageBuilding = false,
): Promise<ProjectReadinessView> {
  const [[projRow], storedSetup] = await Promise.all([
    db
      .select({ environments: project.environments })
      .from(project)
      .where(eq(project.id, projectID))
      .limit(1),
    loadStoredSetupTicket(db, projectID),
  ]);

  const [setupRow] = storedSetup
    ? await db
        .select({
          id: ticket.id,
          title: ticket.title,
          state: ticket.state,
          branchName: ticket.branchName,
          mergeSha: ticket.mergeSha,
        })
        .from(ticket)
        .where(
          and(
            eq(ticket.id, storedSetup.ticketID),
            eq(ticket.projectId, projectID),
            isNull(ticket.trashedAt),
          ),
        )
        .limit(1)
    : [];

  const devEnv = projRow?.environments?.development;
  const manifestVars = Array.isArray(devEnv?.manifest?.["variables"])
    ? (devEnv.manifest["variables"] as Array<{ name?: unknown }>)
    : [];
  const configuredNames = new Set(
    manifestVars.map((v) => (typeof v?.name === "string" ? v.name : "")).filter(Boolean),
  );
  const missingSecretNames = snapshot.templateVarNames.filter((name) => !configuredNames.has(name));
  const stage = readinessStageFor(
    {
      detectedLanguages: snapshot.detectedLanguages,
      recommendedLanguageServers: [],
      ready: snapshot.missing.length === 0,
      factoryFiles: { present: snapshot.present, missing: snapshot.missing },
      runtimes: snapshot.runtimes,
      deliveryArtifacts: [],
      envTemplates: snapshot.envTemplates,
      recommendations: snapshot.recommendations,
    },
    snapshot.configErrors,
  );
  const active = Boolean(setupRow?.branchName);

  return {
    ready: stage === "factory-native",
    stage,
    detectedLanguages: snapshot.detectedLanguages,
    runtimes: snapshot.runtimes,
    factoryFiles: { present: snapshot.present, missing: snapshot.missing },
    configErrors: snapshot.configErrors,
    envTemplates: snapshot.envTemplates,
    missingSecretNames,
    ...(snapshot.hasWorkDockerfile ? { hasWorkDockerfile: true } : {}),
    ...(workImageBuildAvailable ? { workImageBuildAvailable: true } : {}),
    ...(workImageBuilding ? { workImageBuilding: true } : {}),
    setupTicket:
      setupRow && !setupRow.mergeSha
        ? {
            id: setupRow.id,
            title: setupRow.title,
            state: setupRow.state,
            active,
            ...(!active && storedSetup?.startError ? { startError: storedSetup.startError } : {}),
          }
        : null,
    recommendations: snapshot.recommendations,
  };
}

export async function buildProjectReadinessView(
  db: DbExecutor,
  projectID: string,
  report: RepositoryAdoptionReport,
  readOptionalFile?: (path: string) => Promise<string | null>,
): Promise<ProjectReadinessView> {
  const [[projRow], storedSetup, factoryFileContents, envTemplateContents] = await Promise.all([
    db
      .select({ environments: project.environments })
      .from(project)
      .where(eq(project.id, projectID))
      .limit(1),
    loadStoredSetupTicket(db, projectID),
    readOptionalFile
      ? Promise.all(
          report.factoryFiles.present
            .filter((p) => requiredConfiguration.includes(p))
            .map(async (path) => ({ path, content: await readOptionalFile(path) })),
        )
      : Promise.resolve([]),
    readOptionalFile
      ? Promise.all(
          report.envTemplates.slice(0, 3).map((path) => readOptionalFile(path).catch(() => null)),
        )
      : Promise.resolve([]),
  ]);

  const filesToValidate = factoryFileContents.filter(
    (item): item is { path: string; content: string } => typeof item.content === "string",
  );
  const configErrors = filesToValidate.length ? validateAdoptionFiles(filesToValidate).errors : [];

  const [setupRow] = storedSetup
    ? await db
        .select({
          id: ticket.id,
          title: ticket.title,
          state: ticket.state,
          branchName: ticket.branchName,
          mergeSha: ticket.mergeSha,
        })
        .from(ticket)
        .where(
          and(
            eq(ticket.id, storedSetup.ticketID),
            eq(ticket.projectId, projectID),
            isNull(ticket.trashedAt),
          ),
        )
        .limit(1)
    : [];

  const devEnv = projRow?.environments?.development;
  const manifestVars = Array.isArray(devEnv?.manifest?.["variables"])
    ? (devEnv.manifest["variables"] as Array<{ name?: unknown }>)
    : [];
  const configuredNames = new Set(
    manifestVars.map((v) => (typeof v?.name === "string" ? v.name : "")).filter(Boolean),
  );
  const templateNames = collectEnvTemplateNames(
    envTemplateContents.filter((c): c is string => typeof c === "string"),
  );
  const missingSecretNames = templateNames.filter((name) => !configuredNames.has(name));

  const stage = readinessStageFor(report, configErrors);
  const active = Boolean(setupRow?.branchName);

  return {
    ready: stage === "factory-native",
    stage,
    detectedLanguages: report.detectedLanguages,
    runtimes: report.runtimes,
    factoryFiles: report.factoryFiles,
    configErrors,
    envTemplates: report.envTemplates,
    missingSecretNames,
    setupTicket:
      setupRow && !setupRow.mergeSha
        ? {
            id: setupRow.id,
            title: setupRow.title,
            state: setupRow.state,
            active,
            ...(!active && storedSetup?.startError ? { startError: storedSetup.startError } : {}),
          }
        : null,
    recommendations: report.recommendations,
  };
}

export async function ensureFactorySetupTicket(
  db: DbExecutor,
  projectID: string,
  userID: string,
  report: RepositoryAdoptionReport,
  configErrors: readonly { path: string; message: string }[],
): Promise<{ ticketID: string; created: boolean; active: boolean }> {
  const stored = await loadStoredSetupTicket(db, projectID);
  if (stored) {
    const [existing] = await db
      .select({ id: ticket.id, branchName: ticket.branchName, mergeSha: ticket.mergeSha })
      .from(ticket)
      .where(
        and(
          eq(ticket.id, stored.ticketID),
          eq(ticket.projectId, projectID),
          isNull(ticket.trashedAt),
        ),
      )
      .limit(1);
    if (existing && !existing.mergeSha) {
      return { ticketID: existing.id, created: false, active: Boolean(existing.branchName) };
    }
  }

  const ticketID = crypto.randomUUID();
  const stackSummary = [
    report.runtimes.length ? `Runtimes: ${report.runtimes.join(", ")}` : null,
    report.detectedLanguages.length ? `Languages: ${report.detectedLanguages.join(", ")}` : null,
    report.envTemplates.length ? `Environment templates: ${report.envTemplates.join(", ")}` : null,
    report.factoryFiles.missing.length
      ? `Missing factory files: ${report.factoryFiles.missing.join(", ")}`
      : null,
    configErrors.length
      ? `Validation errors: ${configErrors.map((e) => `${e.path}: ${e.message}`).join("; ")}`
      : null,
  ]
    .filter(Boolean)
    .join("\n");

  const summary = [
    "Inspect this imported repository inside the Workspace and author or repair the Kabiro Factory configuration so builds, verification checks, and live app previews work reliably.",
    stackSummary,
  ]
    .filter(Boolean)
    .join("\n\n");

  const acceptanceCriteria = [
    ...(report.factoryFiles.missing.includes(".kabiro/system.json") ||
    configErrors.some((e) => e.path === ".kabiro/system.json")
      ? [
          "Author a valid `.kabiro/system.json` defining the project's apps, build/dev commands, and services based on the actual repository contents. Never invent fake `@sha256:` image digests; omit `runtime` to use Kabiro's default Workspace image when bundled toolchains suffice, or author `.kabiro/images/work/Dockerfile` (pre-baking toolchains and dependencies cleanly) so Kabiro's rootless Kaniko builder can push it to the built-in Forgejo OCI registry and pin the immutable `@sha256` digest automatically.",
        ]
      : []),
    ...(report.factoryFiles.missing.includes(".forgejo/workflows/kabiro-verification.yml") ||
    configErrors.some((e) => e.path === ".forgejo/workflows/kabiro-verification.yml")
      ? [
          "Author a valid `.forgejo/workflows/kabiro-verification.yml` targeting `runs-on: kabiro-verification` on `pull_request` that runs the repository's real lint, typecheck, and test suite.",
        ]
      : []),
    "Verify the build and test commands inside the Workspace container before completing; if missing environment secrets or private package registries block execution, stop cleanly and list the exact required variables or registry prerequisites without retrying blindly or committing credentials.",
  ];

  const canonical = canonicalRequirementContent({
    summary,
    acceptanceCriteria: acceptanceCriteria.length
      ? acceptanceCriteria
      : [
          "Verify `.kabiro/system.json` and `.forgejo/workflows/kabiro-verification.yml` pass validation and workspace checks.",
        ],
    nonGoals: [
      "Do not modify application business logic or commit real secret values into the repository.",
    ],
  });

  await insertInitialTicketIn(db, {
    id: ticketID,
    projectId: projectID,
    title: FACTORY_SETUP_TICKET_TITLE,
    description: summary,
    currentContent: canonical,
    state: "ready",
    createdBy: userID,
  });
  await saveStoredSetupTicket(db, projectID, userID, { ticketID });
  return { ticketID, created: true, active: false };
}

export type StarterTicketLocale = "en" | "de";

type SeedTicketSpec = {
  readonly state: "inbox" | "ready";
  readonly title: string;
  readonly description: string;
  readonly summary: string;
  readonly acceptanceCriteria: readonly string[];
  readonly nonGoals: readonly string[];
};

const SANDBOX_STARTER_TICKETS: Record<StarterTicketLocale, readonly SeedTicketSpec[]> = {
  en: [
    {
      state: "inbox",
      title: "Add Cmd+K quick launcher & dark mode",
      description:
        "Raw idea: let teammates jump straight to any Team Hub resource with Cmd+K and toggle between light and dark theme.",
      summary:
        "Raw idea to explore with the Companion: add a Cmd+K command palette to jump to any Team Hub resource by keyboard, plus a persisted light/dark mode switch in the header.",
      acceptanceCriteria: [
        "Pressing Cmd+K (or Ctrl+K) opens a keyboard-navigable quick launcher searching Team Hub resources by title, URL, and category.",
        "Header includes a light/dark mode toggle that persists across reloads and respects system preference by default.",
      ],
      nonGoals: ["No custom keyboard-shortcut remapping UI is needed."],
    },
    {
      state: "ready",
      title: "Customize Team Hub branding & header",
      description:
        "Fast first Build: personalize the Team Hub title, subtitle, and accent badge, then inspect the result in Live Preview.",
      summary:
        "Update the Team Hub home header in `src/components/team-hub.tsx` with customizable team branding, a clear welcome subtitle, and a live resource count pill so teammates immediately recognize their internal portal.",
      acceptanceCriteria: [
        "Header displays a custom team title, concise welcome subtitle, and live count of available resources and pinned favorites.",
        "The category filter bar stays responsive without horizontal overflow on narrow screens.",
        "Existing authentication dialog and PostgreSQL resource listing tests continue to pass (`npm run check`).",
      ],
      nonGoals: ["Do not add a login wall on `/` or change the Better Auth session endpoints."],
    },
    {
      state: "ready",
      title: "Add expiring team announcements banner",
      description:
        "Full-stack Build: add a PostgreSQL table, validated Server Function, and dismissible announcement banner at the top of Team Hub.",
      summary:
        "Extend Team Hub with a lightweight internal announcement banner backed by PostgreSQL so signed-in teammates can post a short time-limited notice (for example maintenance windows or release freezes) that automatically hides after its expiry timestamp.",
      acceptanceCriteria: [
        "Add a Drizzle schema table and SQL migration for announcements with `id`, `message`, `expiresAt`, `createdBy`, and `createdAt`.",
        "Expose Zod-validated TanStack Start server functions to read active announcements publicly and create/delete announcements only for authenticated users.",
        "Display active announcements cleanly above the Team Hub search bar and verify with automated tests (`npm run check`).",
      ],
      nonGoals: ["No email or Slack push notifications are needed."],
    },
  ],
  de: [
    {
      state: "inbox",
      title: "Cmd+K Quick-Launcher & Dark-Mode ergänzen",
      description:
        "Rohe Idee: Teammitglieder springen per Cmd+K direkt zu jeder Team-Hub-Ressource und können zwischen hellem und dunklem Design wechseln.",
      summary:
        "Rohe Idee zum Verfeinern mit dem Companion: eine Cmd+K-Befehlspalette für direkten Tastatursprung zu jeder Team-Hub-Ressource sowie ein dauerhafter Light/Dark-Mode-Umschalter in der Kopfzeile.",
      acceptanceCriteria: [
        "Cmd+K (bzw. Strg+K) öffnet einen per Tastatur bedienbaren Quick-Launcher mit Suche über Titel, URL und Kategorie.",
        "Die Kopfzeile enthält einen Light/Dark-Umschalter mit dauerhafter Speicherung und System-Standard.",
      ],
      nonGoals: ["Keine eigene Oberfläche zur freien Tastenbelegung nötig."],
    },
    {
      state: "ready",
      title: "Team-Hub-Branding & eigenen Header anpassen",
      description:
        "Schneller erster Build: Titel, Untertitel und Kennzahl-Badge im Team Hub personalisieren und direkt in der Live-Preview prüfen.",
      summary:
        "Personalisiere den Team-Hub-Header in `src/components/team-hub.tsx` mit eigenem Team-Namen, kurzem Willkommens-Untertitel und einer Live-Anzeige für vorhandene Ressourcen und angepinnte Favoriten.",
      acceptanceCriteria: [
        "Der Header zeigt einen eigenen Team-Titel, einen prägnanten Untertitel sowie die aktuelle Anzahl an Ressourcen und Favoriten.",
        "Die Kategorie-Filterleiste bleibt auch auf schmalen Bildschirmen sauber ohne horizontalen Überlauf.",
        "Alle bestehenden Auth- und PostgreSQL-Tests laufen grün (`npm run check`).",
      ],
      nonGoals: [
        "Keine Login-Wand auf `/` einführen und Better-Auth-Endpunkte unverändert lassen.",
      ],
    },
    {
      state: "ready",
      title: "Team-Ankündigungen mit Ablaufdatum ergänzen",
      description:
        "Full-Stack-Build: PostgreSQL-Tabelle, validierte Server Function und kompaktes Ankündigungs-Banner oben im Team Hub.",
      summary:
        "Erweitere den Team Hub um ein kompaktes internes Ankündigungs-Banner in PostgreSQL, über das eingeloggte Teammitglieder zeitlich begrenzte Hinweise (z. B. Wartungsfenster oder Release-Freeze) veröffentlichen können, die nach Ablauf automatisch verschwinden.",
      acceptanceCriteria: [
        "Drizzle-Schema und SQL-Migration für Ankündigungen mit `id`, `message`, `expiresAt`, `createdBy` und `createdAt` anlegen.",
        "Zod-validierte TanStack-Start-Server-Functions bereitstellen: aktive Ankündigungen öffentlich lesbar, Erstellen/Löschen nur mit aktiver Better-Auth-Session.",
        "Aktive Ankündigungen ruhig über der Suche im Team Hub anzeigen und mit Tests verifizieren (`npm run check`).",
      ],
      nonGoals: ["Kein E-Mail- oder Slack-Versand erforderlich."],
    },
  ],
};

export async function seedSandboxStarterTickets(
  db: DbExecutor,
  projectID: string,
  userID: string,
  locale: StarterTicketLocale = "en",
): Promise<void> {
  const specs = SANDBOX_STARTER_TICKETS[locale] ?? SANDBOX_STARTER_TICKETS.en;
  for (const spec of specs) {
    const canonical =
      spec.state === "ready"
        ? canonicalRequirementContent({
            summary: spec.summary,
            acceptanceCriteria: [...spec.acceptanceCriteria],
            nonGoals: [...spec.nonGoals],
          })
        : null;
    await insertInitialTicketIn(db, {
      id: crypto.randomUUID(),
      projectId: projectID,
      title: spec.title,
      description: spec.description,
      currentContent: canonical,
      state: spec.state,
      createdBy: userID,
    });
  }
}
