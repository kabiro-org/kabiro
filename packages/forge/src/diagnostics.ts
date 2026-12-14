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
  mapBounded,
  nonNegInt,
  posInt,
  readBoundedResponseBytes,
  repositoryPath,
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
const MAX_DIAGNOSTIC_STREAM_BYTES = 2 * 1024 * 1024;
const DIAGNOSTIC_OUTPUT_MAX_BYTES = 2_400;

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
  const actionsPath = (repo: ForgeRepository) => `${repositoryPath(repo)}/actions`;
  const readJson = async (route: string) =>
    boundedJson(await send(route), 256 * 1024, "Forge diagnosis response", { allowEmpty: true });
  const sanitizeName = (name: string, maxBytes: number) =>
    excerptBytes(sanitizeVerificationOutput(name, credential), maxBytes);

  async function run(repo: ForgeRepository, id: number, commit: string) {
    const value = runInput.parse(await readJson(`${actionsPath(repo)}/runs/${id}`));
    if (value.commit_sha !== commit)
      throw new Error("Verification run does not match its admitted candidate");
    return value;
  }

  const job = async (repo: ForgeRepository, id: number) =>
    jobInput.parse(await readJson(`${actionsPath(repo)}/jobs/${id}`));

  async function diagnoseFailedJob(
    repo: ForgeRepository,
    item: z.infer<typeof jobInput>,
  ): Promise<
    | { status: "pending" }
    | { status: "execution-failed" | "check-failed"; entry: VerificationDiagnosis["jobs"][number] }
  > {
    const detail = await job(repo, item.id);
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
        { headers: { accept: "text/plain" } },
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
    if (!listed.length) throw new Error("Verification jobs are unavailable");
    if (!terminal.has(current.status) || listed.some((item) => !terminal.has(item.status)))
      return {
        kind: "pending",
        summary: "Waiting for the exact Verification jobs to finish.",
        jobs: [],
      };
    const failed = listed.filter((item) => item.status === "failure");
    if (current.status !== "failure" || !failed.length || failed.length > 8)
      throw new Error("No bounded failed workflow step was established");
    const diagnosedJobs = await mapBounded(failed, 4, (item) => diagnoseFailedJob(repo, item));
    const jobs: VerificationDiagnosis["jobs"] = [];
    let executionFailed = false;
    for (const diagnosed of diagnosedJobs) {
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
        const listed = z
          .array(jobInput)
          .parse(await readJson(`${actionsPath(repo)}/runs/${runID}/jobs`));
        if (!listed.length || listed.length > 8)
          throw new Error("Verification job observations are incomplete");
        const details = await mapBounded(listed, 4, (item) => job(repo, item.id));
        let complete = terminal.has(current.status);
        for (const detail of details) {
          const steps = detail.steps ?? [];
          complete &&=
            terminal.has(detail.status) &&
            steps.length > 0 &&
            steps.length <= 16 &&
            steps.every((step) => terminal.has(step.status)) &&
            (current.status !== "success" ||
              detail.status === "success" ||
              detail.status === "skipped");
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
        receipt.complete = complete;
      } catch {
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
      const response = await send(
        `${actionsPath(repo)}/jobs/${input.jobID}/logs?attempt=${input.attempt}&step=${input.step}`,
        {
          headers: { accept: "text/plain", range: `bytes=${input.offset}-${input.offset + 4095}` },
        },
      );
      const bytes = await readBoundedResponseBytes(response, 4096, "Forge diagnosis response", {
        allowEmpty: true,
      });
      const match = response.headers.get("content-range")?.match(/^bytes \d+-(\d+)\/(\d+)$/);
      const nextOffset =
        match && Number(match[1]) + 1 < Number(match[2]) ? Number(match[1]) + 1 : null;
      return {
        output: sanitizeVerificationOutput(bytes.toString("utf8"), credential),
        nextOffset,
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
  let total = 0;
  let truncated = false;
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
    const budget = DIAGNOSTIC_OUTPUT_MAX_BYTES - Buffer.byteLength(prefix);
    return prefix + tailUtf8(Buffer.from(sanitized), budget);
  } finally {
    await reader.cancel().catch(() => {});
  }
}
