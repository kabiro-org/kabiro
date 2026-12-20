import type { VerificationDiagnosis, VerificationReceipt } from "#domain/agent-execution";
import type { ForgeRepository } from "./contracts";
import {
  boundedJson,
  excerptBytes,
  type ForgeTransport,
  readBoundedResponseBytes,
  repositoryPath,
} from "./forge-http";

type RunResponse = {
  id: number;
  commit_sha: string;
  workflow_id: string;
  event: string;
  status: string;
};
type JobResponse = {
  id: number;
  run_id: number;
  attempt: number;
  name: string;
  status: string;
  steps?: Array<{ number: number; name: string; status: string }>;
};

const terminal = new Set(["success", "failure", "cancelled", "skipped"]);
const MAX_DIAGNOSTIC_STREAM_BYTES = 2 * 1024 * 1024;
const DIAGNOSTIC_OUTPUT_MAX_BYTES = 2_400;

const mapStatus = (value: string): VerificationReceipt["status"] =>
  terminal.has(value)
    ? (value as VerificationReceipt["status"])
    : ["running", "waiting", "blocked"].includes(value)
      ? "pending"
      : "unknown";

const diag = (
  kind: VerificationDiagnosis["kind"],
  summary: string,
  jobs: VerificationDiagnosis["jobs"] = [],
): VerificationDiagnosis => ({ kind, summary, jobs });

export function createForgejoDiagnostics(transport: ForgeTransport, credential: string) {
  const actionsPath = (repo: ForgeRepository) => `${repositoryPath(repo)}/actions`;
  const readJson = async <T>(route: string) =>
    (await boundedJson(await transport.response(route), 256 * 1024, "Forge diagnosis response", {
      allowEmpty: true,
    })) as T;
  const sanitizeName = (name: string, maxBytes: number) =>
    excerptBytes(sanitizeVerificationOutput(name, credential), maxBytes);
  const readRun = async (repo: ForgeRepository, id: number, commit: string) => {
    const value = await readJson<RunResponse>(`${actionsPath(repo)}/runs/${id}`);
    if (value.commit_sha !== commit)
      throw new Error("Verification run does not match its admitted candidate");
    return value;
  };
  const readJob = (repo: ForgeRepository, id: number) =>
    readJson<JobResponse>(`${actionsPath(repo)}/jobs/${id}`);
  const listJobs = (repo: ForgeRepository, runID: number) =>
    readJson<JobResponse[]>(`${actionsPath(repo)}/runs/${runID}/jobs`);

  async function diagnoseFailedJob(
    repo: ForgeRepository,
    item: JobResponse,
  ): Promise<
    | { status: "pending" }
    | { status: "execution-failed" | "check-failed"; entry: VerificationDiagnosis["jobs"][number] }
  > {
    const detail = await readJob(repo, item.id);
    if (detail.status !== "failure") return { status: "pending" };
    const steps = detail.steps ?? [];
    const last = Math.max(0, ...steps.map((s) => s.number));
    const failure = steps.find((s) => s.status === "failure" && s.number > 0 && s.number < last);
    const name = sanitizeName(item.name, 200);
    if (!failure)
      return { status: "execution-failed", entry: { id: item.id, attempt: item.attempt, name } };
    const logPath = `${actionsPath(repo)}/jobs/${item.id}/logs?attempt=${item.attempt}&step=${failure.number}`;
    const ranged = await transport.send(logPath, {
      headers: { accept: "text/plain", range: `bytes=-${DIAGNOSTIC_OUTPUT_MAX_BYTES * 3}` },
    });
    const logRes = ranged.ok
      ? ranged
      : ranged.status === 416
        ? await transport.response(logPath, { headers: { accept: "text/plain" } })
        : await (async () => {
            await ranged.body?.cancel();
            return transport.response(logPath, { headers: { accept: "text/plain" } });
          })();
    const output = await readVerificationDiagnostic(logRes, credential);
    if (!output.trim()) throw new Error("Failed step output is unavailable");
    return {
      status: "check-failed",
      entry: {
        id: item.id,
        attempt: item.attempt,
        name,
        step: failure.number,
        stepName: sanitizeName(failure.name, 200),
        output,
      },
    };
  }

  async function diagnoseVerificationInner(
    repo: ForgeRepository,
    runID: number,
    commit: string,
  ): Promise<VerificationDiagnosis> {
    const current = await readRun(repo, runID, commit);
    if (current.status === "cancelled" || current.status === "skipped")
      return diag(
        current.status,
        `Verification was ${current.status}. No application defect was established.`,
      );
    const listed = await listJobs(repo, runID);
    if (!listed.length) throw new Error("Verification jobs are unavailable");
    if (!terminal.has(current.status) || listed.some((item) => !terminal.has(item.status)))
      return diag("pending", "Waiting for the exact Verification jobs to finish.");
    const failed = listed.filter((item) => item.status === "failure");
    if (current.status !== "failure" || !failed.length || failed.length > 8)
      throw new Error("No bounded failed workflow step was established");
    const diagnosedJobs = await Promise.all(failed.map((item) => diagnoseFailedJob(repo, item)));
    if (diagnosedJobs.some((d) => d.status === "pending"))
      return diag("pending", "The Verification job changed while its diagnosis was being read.");
    const settled = diagnosedJobs as Array<{
      status: "execution-failed" | "check-failed";
      entry: VerificationDiagnosis["jobs"][number];
    }>;
    const jobs = settled.map((d) => d.entry);
    const executionFailed = settled.some((d) => d.status === "execution-failed");
    return diag(
      executionFailed ? "execution-failed" : "check-failed",
      executionFailed
        ? "Verification could not execute its checks successfully. Inspect the runner or job setup; no automatic code correction was started."
        : `Verification failed in ${excerptBytes(jobs.map((i) => `${i.name}: ${i.stepName}`).join("; "), 850)}.`,
      jobs,
    );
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
        const current = await readRun(repo, runID, commit);
        receipt.status = mapStatus(current.status);
        const listed = await listJobs(repo, runID);
        if (!listed.length || listed.length > 8)
          throw new Error("Verification job observations are incomplete");
        const details = await Promise.all(listed.map((item) => readJob(repo, item.id)));
        let complete = terminal.has(current.status);
        for (const detail of details) {
          const steps = detail.steps ?? [];
          complete &&=
            terminal.has(detail.status) &&
            steps.length > 0 &&
            steps.length <= 16 &&
            steps.every((s) => terminal.has(s.status)) &&
            (current.status !== "success" ||
              detail.status === "success" ||
              detail.status === "skipped");
          receipt.jobs.push({
            id: detail.id,
            attempt: detail.attempt,
            name: sanitizeName(detail.name, 120),
            status: mapStatus(detail.status),
            steps: steps.slice(0, 16).map((s) => ({
              number: s.number,
              name: sanitizeName(s.name, 120),
              status: mapStatus(s.status),
            })),
          });
        }
        receipt.complete = complete;
      } catch {
        receipt.complete = false;
      }
      return receipt;
    },
    async diagnoseVerification(
      repo: ForgeRepository,
      runID: number,
      commit: string,
    ): Promise<VerificationDiagnosis> {
      try {
        return await diagnoseVerificationInner(repo, runID, commit);
      } catch {
        return diag(
          "unavailable",
          "Verification failed, but its exact failed-step diagnosis is unavailable. No automatic code correction was started.",
        );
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
      const response = await transport.response(
        `${actionsPath(repo)}/jobs/${input.jobID}/logs?attempt=${input.attempt}&step=${input.step}`,
        {
          headers: { accept: "text/plain", range: `bytes=${input.offset}-${input.offset + 4095}` },
        },
      );
      const bytes = await readBoundedResponseBytes(response, 4096, "Forge diagnosis response", {
        allowEmpty: true,
      });
      const match = response.headers.get("content-range")?.match(/^bytes \d+-(\d+)\/(\d+)$/);
      return {
        output: sanitizeVerificationOutput(bytes.toString("utf8"), credential),
        nextOffset: match && Number(match[1]) + 1 < Number(match[2]) ? Number(match[1]) + 1 : null,
      };
    },
  };
}

function sanitizeVerificationOutput(text: string, credential: string) {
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

function tailUtf8(buf: Buffer, maxBytes: number) {
  let start = Math.max(0, buf.length - maxBytes);
  while (start < buf.length && ((buf[start] ?? 0) & 0xc0) === 0x80) start++;
  return buf.subarray(start).toString("utf8");
}

async function readVerificationDiagnostic(response: Response, credential: string) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Failed step output is unavailable");
  const windowBytes = DIAGNOSTIC_OUTPUT_MAX_BYTES * 2;
  let [total, truncated] = [0, false];
  let tail: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  try {
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      const remaining = MAX_DIAGNOSTIC_STREAM_BYTES - total;
      const overLimit = next.value.byteLength > remaining;
      const chunk = Buffer.from(
        next.value.buffer,
        next.value.byteOffset,
        overLimit ? remaining : next.value.byteLength,
      );
      total += chunk.length;
      const combined = Buffer.concat([tail, chunk]);
      tail =
        combined.length > windowBytes ? combined.subarray(combined.length - windowBytes) : combined;
      if (overLimit || total >= MAX_DIAGNOSTIC_STREAM_BYTES) {
        truncated = true;
        break;
      }
    }
    if (!total) throw new Error("Failed step output is unavailable");
    const sanitized = sanitizeVerificationOutput(tailUtf8(tail, windowBytes), credential);
    const prefix = truncated ? `[Output truncated after ${total} bytes]\n` : "";
    return (
      prefix +
      tailUtf8(Buffer.from(sanitized), DIAGNOSTIC_OUTPUT_MAX_BYTES - Buffer.byteLength(prefix))
    );
  } finally {
    await reader.cancel().catch(() => {});
  }
}
