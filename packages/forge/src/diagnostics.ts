import { z } from "zod";
import {
  type VerificationDiagnosis,
  type VerificationReceipt,
  verificationReceiptInput,
} from "#domain/agent-execution";
import type { ForgeRepository } from "./contracts";
import {
  boundedJson,
  excerptBytes,
  nonNegInt,
  posInt,
  readBoundedResponseBytes,
} from "./forge-http";

const runInput = z.object({
  id: posInt,
  commit_sha: z.string(),
  workflow_id: z.string(),
  event: z.string(),
  status: z.string(),
});
const jobInput = z.object({
  id: posInt,
  run_id: posInt,
  attempt: posInt,
  name: z.string().max(200),
  status: z.string(),
  steps: z.array(z.object({ number: nonNegInt, name: z.string(), status: z.string() })).optional(),
});
const terminal = new Set(["success", "failure", "cancelled", "skipped"]);

function parseVerifiedContentRange(response: Response, offset: number | undefined) {
  const contentRange = response.headers.get("content-range")?.match(/^bytes (\d+)-(\d+)\/(\d+)$/);
  if (response.status === 206) {
    if (!contentRange || (offset !== undefined && Number(contentRange[1]) !== offset))
      throw new Error("Verification log range changed");
    return { end: Number(contentRange[2]) + 1, total: Number(contentRange[3]) };
  }
  if (offset) throw new Error("Forge did not honor the log offset");
  return contentRange ? { end: Number(contentRange[2]) + 1, total: Number(contentRange[3]) } : null;
}

const mapStatus = (value: string): VerificationReceipt["status"] =>
  terminal.has(value)
    ? (value as VerificationReceipt["status"])
    : ["running", "waiting", "blocked"].includes(value)
      ? "pending"
      : "unknown";

export function createForgejoDiagnostics(
  send: (path: string, init?: RequestInit) => Promise<Response>,
  credential: string,
) {
  const actionsPath = (repo: ForgeRepository) =>
    `repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/actions`;
  const readJson = async (route: string) =>
    boundedJson(await send(route), 256 * 1024, "Forge diagnosis response", { allowEmpty: true });
  const sanitizeName = (name: string, maxBytes: number) =>
    excerptBytes(sanitizeVerificationOutput(name, credential), maxBytes);

  async function run(repo: ForgeRepository, id: number, commit: string) {
    const value = runInput.parse(await readJson(`${actionsPath(repo)}/runs/${id}`));
    if (
      value.id !== id ||
      value.commit_sha !== commit ||
      value.workflow_id !== "kabiro-verification.yml" ||
      value.event !== "pull_request"
    )
      throw new Error("Verification run does not match its admitted candidate");
    return value;
  }

  async function job(repo: ForgeRepository, runID: number, id: number, attempt: number) {
    const value = jobInput.parse(await readJson(`${actionsPath(repo)}/jobs/${id}`));
    if (value.id !== id || value.run_id !== runID || value.attempt !== attempt)
      throw new Error("Verification job or attempt changed");
    return value;
  }

  async function observedJobs(repo: ForgeRepository, runID: number) {
    const response = await send(`${actionsPath(repo)}/runs/${runID}/jobs?limit=9&page=1`);
    const items = z
      .array(jobInput)
      .parse(
        await boundedJson(response, 256 * 1024, "Forge diagnosis response", { allowEmpty: true }),
      );
    const total = response.headers.get("x-total-count");
    if (
      !items.length ||
      items.length > 8 ||
      /rel="next"/.test(response.headers.get("link") ?? "") ||
      (total !== null && (!/^\d+$/.test(total) || Number(total) !== items.length)) ||
      new Set(items.map((item) => item.id)).size !== items.length ||
      items.some((item) => item.run_id !== runID)
    )
      throw new Error("Verification job observations are incomplete");
    return items;
  }

  async function diagnoseFailedJob(
    repo: ForgeRepository,
    runID: number,
    item: z.infer<typeof jobInput>,
  ): Promise<
    | { status: "pending" }
    | { status: "execution-failed" | "check-failed"; entry: VerificationDiagnosis["jobs"][number] }
  > {
    const detail = await job(repo, runID, item.id, item.attempt);
    if (detail.status !== "failure") return { status: "pending" };
    const steps = detail.steps ?? [];
    const last = Math.max(0, ...steps.map((step) => step.number));
    const failure = steps.find(
      (step) => step.status === "failure" && step.number > 0 && step.number < last,
    );
    const name = sanitizeName(item.name, 200);
    if (!failure) {
      return { status: "execution-failed", entry: { id: item.id, attempt: item.attempt, name } };
    }
    const diagnostic = await readVerificationDiagnostic(
      await send(
        `${actionsPath(repo)}/jobs/${item.id}/logs?attempt=${item.attempt}&step=${failure.number}`,
        { headers: { accept: "text/plain", range: "bytes=0-" } },
      ),
      credential,
    );
    if (!diagnostic.trim()) throw new Error("Failed step output is unavailable");
    return {
      status: "check-failed",
      entry: {
        id: item.id,
        attempt: item.attempt,
        name,
        step: failure.number,
        stepName: sanitizeName(failure.name, 200),
        output: diagnostic,
      },
    };
  }

  async function diagnoseVerificationInner(
    repo: ForgeRepository,
    runID: number,
    commit: string,
  ): Promise<VerificationDiagnosis> {
    const current = await run(repo, runID, commit);
    if (current.status === "cancelled" || current.status === "skipped")
      return {
        kind: current.status,
        summary: `Verification was ${current.status}. No application defect was established.`,
        jobs: [],
      };
    const listed = z
      .array(jobInput)
      .parse(await readJson(`${actionsPath(repo)}/runs/${runID}/jobs`));
    if (!listed.length || listed.some((item) => item.run_id !== runID))
      throw new Error("Verification jobs are unavailable or mismatched");
    if (!terminal.has(current.status) || listed.some((item) => !terminal.has(item.status)))
      return {
        kind: "pending",
        summary: "Waiting for the exact Verification jobs to finish.",
        jobs: [],
      };
    const failed = listed.filter((item) => item.status === "failure");
    if (current.status !== "failure" || !failed.length || failed.length > 8)
      throw new Error("No bounded failed workflow step was established");
    const jobs: VerificationDiagnosis["jobs"] = [];
    let executionFailed = false;
    for (const item of failed) {
      const diagnosed = await diagnoseFailedJob(repo, runID, item);
      if (diagnosed.status === "pending")
        return {
          kind: "pending",
          summary: "The Verification job changed while its diagnosis was being read.",
          jobs: [],
        };
      if (diagnosed.status === "execution-failed") executionFailed = true;
      jobs.push(diagnosed.entry);
    }
    return {
      kind: executionFailed ? "execution-failed" : "check-failed",
      summary: executionFailed
        ? "Verification could not execute its checks successfully. Inspect the runner or job setup; no automatic code correction was started."
        : `Verification failed in ${excerptBytes(jobs.map((item) => `${item.name}: ${item.stepName}`).join("; "), 850)}.`,
      jobs,
    };
  }

  return {
    async observeVerification(
      repo: ForgeRepository,
      runID: number,
      commit: string,
    ): Promise<VerificationReceipt> {
      const receipt: VerificationReceipt = {
        commit,
        runId: runID,
        workflow: "kabiro-verification.yml",
        status: "unknown",
        complete: false,
        jobs: [],
        changes: null,
      };
      try {
        const current = await run(repo, runID, commit);
        receipt.status = mapStatus(current.status);
        // A bounded first page is evidence only when the server confirms no next page.
        const listed = await observedJobs(repo, runID);
        let complete = terminal.has(current.status);
        for (const item of listed) {
          const detail = await job(repo, runID, item.id, item.attempt);
          const steps = detail.steps ?? [];
          complete &&=
            detail.status === item.status &&
            terminal.has(detail.status) &&
            steps.length > 0 &&
            steps.length <= 16 &&
            new Set(steps.map((step) => step.number)).size === steps.length &&
            steps.every((step) => terminal.has(step.status)) &&
            (current.status !== "success" ||
              detail.status === "success" ||
              detail.status === "skipped") &&
            (detail.status !== "success" ||
              steps.every((step) => ["success", "skipped"].includes(step.status)));
          receipt.jobs.push({
            id: detail.id,
            attempt: detail.attempt,
            name: sanitizeName(detail.name, 120),
            status: mapStatus(detail.status),
            steps: steps.slice(0, 16).map((step) => ({
              number: step.number,
              name: sanitizeName(step.name, 120),
              status: mapStatus(step.status),
            })),
          });
        }
        const confirmedJobs = await observedJobs(repo, runID);
        const identities = (items: z.infer<typeof jobInput>[]) =>
          items
            .map((item) => `${item.id}:${item.attempt}:${item.status}`)
            .sort()
            .join(",");
        const confirmed = await run(repo, runID, commit);
        receipt.status = mapStatus(confirmed.status);
        receipt.complete =
          complete &&
          confirmed.status === current.status &&
          identities(listed) === identities(confirmedJobs);
      } catch {
        // Missing observations never become invented passing checks or log scraping.
        receipt.complete = false;
      }
      return verificationReceiptInput.parse(receipt);
    },
    async diagnoseVerification(
      repo: ForgeRepository,
      runID: number,
      commit: string,
    ): Promise<VerificationDiagnosis> {
      try {
        return await diagnoseVerificationInner(repo, runID, commit);
      } catch {
        return {
          kind: "unavailable",
          summary:
            "Verification failed, but its exact failed-step diagnosis is unavailable. No automatic code correction was started.",
          jobs: [],
        };
      }
    },
    async readVerificationLog(
      repo: ForgeRepository,
      input: {
        runID: number;
        commit: string;
        jobID: number;
        attempt: number;
        step: number;
        offset: number;
      },
    ) {
      await run(repo, input.runID, input.commit);
      const detail = await job(repo, input.runID, input.jobID, input.attempt);
      if (!detail.steps?.some((step) => step.number === input.step && step.status === "failure"))
        throw new Error("This is not the recorded failed step");
      const range =
        input.offset === undefined ? "bytes=-8192" : `bytes=${input.offset}-${input.offset + 4095}`;
      const response = await send(
        `${actionsPath(repo)}/jobs/${input.jobID}/logs?attempt=${input.attempt}&step=${input.step}`,
        { headers: { accept: "text/plain", range } },
      );
      const parsedRange = parseVerifiedContentRange(response, input.offset);
      const bytes = await readBoundedResponseBytes(
        response,
        input.offset === undefined ? 8192 : 4096,
        "Forge diagnosis response",
        { allowEmpty: true },
      );
      const end = parsedRange ? parsedRange.end : bytes.length;
      return {
        output: sanitizeVerificationOutput(Buffer.from(bytes).toString("utf8"), credential),
        nextOffset: parsedRange && end < parsedRange.total ? end : null,
      };
    },
  };
}

// Native logs stay in Forgejo. Keep a bounded, sanitized hint with its original
// byte cursor so correction can read the failure, not page through passing output.
export function sanitizeVerificationOutput(text: string, credential: string) {
  return (
    (credential ? text.replaceAll(credential, "<REDACTED>") : text)
      // biome-ignore lint/suspicious/noControlCharactersInRegex: Strip native ANSI output.
      .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
      .replace(
        /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g,
        "<REDACTED PRIVATE KEY>",
      )
      .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, "$1<REDACTED>@")
      .replace(/\b(Bearer|Basic)\s+[a-z0-9+/_.=-]+/gi, "$1 <REDACTED>")
      .replace(
        /((?:["']?[\w.-]*(?:token|password|secret|api[_-]?key|credential)[\w.-]*["']?)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
        "$1<REDACTED>",
      )
      // biome-ignore lint/suspicious/noControlCharactersInRegex: Preserve tabs and newlines only.
      .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "")
  );
}

function failurePriority(line: string) {
  const content = line.replace(/^\d{4}-\d\d-\d\dT\S+\s+/, "").trimStart();
  if (/^(?:[✔✓]|PASS\b)/.test(content)) return 0;
  // Passing negative cases can log expected application errors. Prefer actual
  // assertion/compiler failures, then test-runner failures, over those messages.
  if (/\bAssertionError\b|\bassertion failed\b|\berror TS\d+\b/i.test(content)) return 3;
  if (/^(?:[✖×]|FAIL(?:ED)?\b|not ok\b|--- FAIL:)/i.test(content)) return 2;
  return /\b(?:\w*Error|Exception)\b|\berror:|^(?:fatal|panic):|\bexit (?:status|code)\s*:?\s*[1-9]\d*/i.test(
    content,
  )
    ? 1
    : 0;
}

type DiagnosticStreamState = {
  pending: Buffer;
  lineBytes: number;
  lineStart: number;
  total: number;
  oversized: boolean;
  privateKey: boolean;
  short: string | null;
  tail: string;
  recent: { offset: number; text: string }[];
  selection: { priority: number; offset: number; text: string; remaining: number } | null;
};

function flushDiagnosticLine(
  state: DiagnosticStreamState,
  credential: string,
  newline: boolean,
): void {
  let raw = state.oversized ? "[Overlong native log line omitted]" : state.pending.toString("utf8");
  const begin = /-----BEGIN [^-]*PRIVATE KEY-----/.test(raw);
  const end = /-----END [^-]*PRIVATE KEY-----/.test(raw);
  if (state.privateKey || begin) {
    state.privateKey = !end;
    raw = "<REDACTED PRIVATE KEY>";
  }
  const text = `${excerptBytes(sanitizeVerificationOutput(raw, credential), 1600)}\n`;
  if (state.short !== null) {
    state.short += text;
    if (Buffer.byteLength(state.short) > 2000) state.short = null;
  }
  state.tail = Buffer.from(state.tail + text)
    .subarray(-600)
    .toString("utf8");
  const priority = failurePriority(text);
  if (priority > (state.selection?.priority ?? 0)) {
    state.selection = {
      priority,
      offset: state.recent[0]?.offset ?? state.lineStart,
      text: state.recent.map((item) => item.text).join("") + text,
      remaining: 12,
    };
  } else if (state.selection && state.selection.remaining > 0) {
    state.selection.text = excerptBytes(state.selection.text + text, 1500);
    state.selection.remaining--;
  }
  state.recent.push({ offset: state.lineStart, text: excerptBytes(text, 400) });
  if (state.recent.length > 3) state.recent.shift();
  state.lineStart += state.lineBytes + (newline ? 1 : 0);
  state.pending = Buffer.alloc(0);
  state.lineBytes = 0;
  state.oversized = false;
}

function consumeDiagnosticChunk(
  state: DiagnosticStreamState,
  bytes: Buffer,
  credential: string,
): void {
  state.total += bytes.length;
  for (let start = 0; start < bytes.length; ) {
    const boundary = bytes.indexOf(10, start);
    const end = boundary < 0 ? bytes.length : boundary;
    const part = bytes.subarray(start, end);
    state.lineBytes += part.length;
    if (state.lineBytes > 16 * 1024) {
      state.oversized = true;
      state.pending = Buffer.alloc(0);
    } else if (!state.oversized) {
      state.pending = Buffer.concat([state.pending, part]);
    }
    if (boundary < 0) break;
    flushDiagnosticLine(state, credential, true);
    start = boundary + 1;
  }
}

export async function readVerificationDiagnostic(response: Response, credential: string) {
  const range = response.headers.get("content-range")?.match(/^bytes 0-(\d+)\/(\d+)$/);
  if (response.status === 206 && (!range || Number(range[1]) + 1 !== Number(range[2]))) {
    await response.body?.cancel();
    throw new Error("Failed step log is not a complete native stream");
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Failed step output is unavailable");
  const state: DiagnosticStreamState = {
    pending: Buffer.alloc(0),
    lineBytes: 0,
    lineStart: 0,
    total: 0,
    oversized: false,
    privateKey: false,
    short: "",
    tail: "",
    recent: [],
    selection: null,
  };
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      consumeDiagnosticChunk(state, Buffer.from(chunk.value), credential);
    }
    if (state.lineBytes) flushDiagnosticLine(state, credential, false);
    if (!state.total || (range && state.total !== Number(range[2])))
      throw new Error("Failed step log stream was empty or incomplete");
    if (state.short !== null) return state.short;
    if (state.selection)
      return `[Failure-looking output near native byte ${state.selection.offset}; read this offset for full context]\n${excerptBytes(state.selection.text, 1500)}\n[End of failed step output]\n${state.tail}`;
    return `[No failure marker found in ${state.total} native bytes; read the step log for context]\n[End of failed step output]\n${state.tail}`;
  } finally {
    await reader.cancel().catch(() => {});
  }
}
