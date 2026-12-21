import type { VerificationDiagnosis, VerificationReceipt } from "#domain/agent-execution";
import { redactSecrets } from "#domain/schema-primitives";
import type { ForgeRepository } from "./contracts";
import { actionsPath, excerptBytes, type ForgeTransport } from "./forge-http";

type RunRes = { id: number; status: string };
type JobRes = {
  id: number;
  run_id: number;
  attempt: number;
  name: string;
  status: string;
  steps?: Array<{ number: number; name: string; status: string }>;
};

const TERMINAL = new Set(["success", "failure", "cancelled", "skipped"]);
const MAX_DIAG_BYTES = 2_400;

const mapStatus = (v: string): VerificationReceipt["status"] =>
  TERMINAL.has(v)
    ? (v as VerificationReceipt["status"])
    : ["running", "waiting", "blocked"].includes(v)
      ? "pending"
      : "unknown";

const diag = (
  kind: VerificationDiagnosis["kind"],
  summary: string,
  jobs: VerificationDiagnosis["jobs"] = [],
): VerificationDiagnosis => ({ kind, summary, jobs });

function sanitizeOutput(text: string, credential: string) {
  return redactSecrets(credential ? text.replaceAll(credential, "[redacted]") : text)
    .replace(
      // biome-ignore lint/suspicious/noControlCharactersInRegex: Strip native ANSI escape sequences and control chars.
      /\u001b\[[0-?]*[ -/]*[@-~]|[\u0000-\u0008\u000b-\u001f\u007f]/g,
      "",
    )
    .replace(
      /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g,
      "[redacted private key]",
    )
    .replace(
      /(["']?[\w.-]+_(?:token|password|secret|api[_-]?key|credential)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      "$1[redacted]",
    );
}

function tailUtf8(text: string, maxBytes: number) {
  const buf = Buffer.from(text);
  let start = Math.max(0, buf.length - maxBytes);
  while (start < buf.length && ((buf[start] ?? 0) & 0xc0) === 0x80) start++;
  return buf.subarray(start).toString("utf8");
}

export function createForgejoDiagnostics(transport: ForgeTransport, credential: string) {
  const cleanName = (name: string, max: number) =>
    excerptBytes(sanitizeOutput(name, credential), max);
  const readRun = (repo: ForgeRepository, id: number) =>
    transport.json<RunRes>(`${actionsPath(repo)}/runs/${id}`);
  const readJob = (repo: ForgeRepository, id: number) =>
    transport.json<JobRes>(`${actionsPath(repo)}/jobs/${id}`);
  const listJobs = (repo: ForgeRepository, runID: number) =>
    transport.json<JobRes[]>(`${actionsPath(repo)}/runs/${runID}/jobs`);

  async function diagnoseFailedJob(repo: ForgeRepository, item: JobRes) {
    const detail = await readJob(repo, item.id);
    if (detail.status !== "failure") return { status: "pending" as const };
    const steps = detail.steps ?? [];
    const last = Math.max(0, ...steps.map((s) => s.number));
    const failure = steps.find((s) => s.status === "failure" && s.number > 0 && s.number < last);
    const name = cleanName(item.name, 200);
    if (!failure)
      return {
        status: "execution-failed" as const,
        entry: { id: item.id, attempt: item.attempt, name },
      };
    const res = await transport.response(
      `${actionsPath(repo)}/jobs/${item.id}/logs?attempt=${item.attempt}&step=${failure.number}`,
      { headers: { accept: "text/plain" } },
    );
    const output = tailUtf8(sanitizeOutput(await res.text(), credential), MAX_DIAG_BYTES);
    if (!output.trim()) throw new Error("Failed step output is unavailable");
    return {
      status: "check-failed" as const,
      entry: {
        id: item.id,
        attempt: item.attempt,
        name,
        step: failure.number,
        stepName: cleanName(failure.name, 200),
        output,
      },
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
        const current = await readRun(repo, runID);
        receipt.status = mapStatus(current.status);
        const listed = await listJobs(repo, runID);
        if (!listed.length) return receipt;
        const details = await Promise.all(listed.map((item) => readJob(repo, item.id)));
        let complete = TERMINAL.has(current.status);
        for (const d of details) {
          const steps = d.steps ?? [];
          complete &&=
            TERMINAL.has(d.status) &&
            steps.length > 0 &&
            steps.every((s) => TERMINAL.has(s.status)) &&
            (current.status !== "success" || d.status === "success" || d.status === "skipped");
          receipt.jobs.push({
            id: d.id,
            attempt: d.attempt,
            name: cleanName(d.name, 120),
            status: mapStatus(d.status),
            steps: steps.map((s) => ({
              number: s.number,
              name: cleanName(s.name, 120),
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
      _commit?: string,
    ): Promise<VerificationDiagnosis> {
      try {
        const current = await readRun(repo, runID);
        if (current.status === "cancelled" || current.status === "skipped")
          return diag(
            current.status,
            `Verification was ${current.status}. No application defect was established.`,
          );
        const listed = await listJobs(repo, runID);
        if (!listed.length) throw new Error("Verification jobs are unavailable");
        if (!TERMINAL.has(current.status) || listed.some((item) => !TERMINAL.has(item.status)))
          return diag("pending", "Waiting for the exact Verification jobs to finish.");
        const failed = listed.filter((item) => item.status === "failure");
        if (current.status !== "failure" || !failed.length)
          throw new Error("No failed workflow step was established");
        const diagnosed = await Promise.all(failed.map((item) => diagnoseFailedJob(repo, item)));
        if (diagnosed.some((d) => d.status === "pending"))
          return diag(
            "pending",
            "The Verification job changed while its diagnosis was being read.",
          );
        const settled = diagnosed as Array<{
          status: "execution-failed" | "check-failed";
          entry: VerificationDiagnosis["jobs"][number];
        }>;
        const jobs = settled.map((d) => d.entry);
        const execFailed = settled.some((d) => d.status === "execution-failed");
        return diag(
          execFailed ? "execution-failed" : "check-failed",
          execFailed
            ? "Verification could not execute its checks successfully. Inspect the runner or job setup; no automatic code correction was started."
            : `Verification failed in ${excerptBytes(jobs.map((i) => `${i.name}: ${i.stepName}`).join("; "), 850)}.`,
          jobs,
        );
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
      const match = response.headers.get("content-range")?.match(/^bytes \d+-(\d+)\/(\d+)$/);
      return {
        output: sanitizeOutput(await response.text(), credential),
        nextOffset: match && Number(match[1]) + 1 < Number(match[2]) ? Number(match[1]) + 1 : null,
      };
    },
  };
}
