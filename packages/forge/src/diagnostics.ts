import type { VerificationDiagnosis, VerificationReceipt } from "#domain/agent-execution";
import { redactSecrets } from "#domain/schema-primitives";
import type { ActionRunState, ForgeRepository } from "./contracts";
import { actionsPath, excerptBytes, type ForgeTransport } from "./forge-http";

type JobRes = {
  id: number;
  attempt: number;
  name: string;
  status: string;
  steps?: Array<{ number: number; name: string; status: string }>;
};

const TERMINAL = new Set(["success", "failure", "cancelled", "skipped"]);
const mapStatus = (v: string): VerificationReceipt["status"] =>
  TERMINAL.has(v)
    ? (v as VerificationReceipt["status"])
    : ["running", "waiting", "blocked"].includes(v)
      ? "pending"
      : "unknown";

const sanitizeOutput = (text: string, credential: string) =>
  redactSecrets(credential ? text.replaceAll(credential, "[redacted]") : text).replace(
    // biome-ignore lint/suspicious/noControlCharactersInRegex: Strip native ANSI escape sequences and control chars.
    /\u001b\[[0-?]*[ -/]*[@-~]|[\u0000-\u0008\u000b-\u001f\u007f]/g,
    "",
  );

function tailUtf8(text: string, maxBytes: number) {
  const buf = Buffer.from(text);
  let start = Math.max(0, buf.length - maxBytes);
  while (start < buf.length && ((buf[start] ?? 0) & 0xc0) === 0x80) start++;
  return buf.subarray(start).toString("utf8");
}

export function createForgejoDiagnostics(transport: ForgeTransport, credential: string) {
  const clean = (name: string, max: number) => excerptBytes(sanitizeOutput(name, credential), max);
  const act = <T>(repo: ForgeRepository, sub: string) =>
    transport.json<T>(`${actionsPath(repo)}/${sub}`);

  return {
    /** The caller's exact run read is reused; one job-list and one detail read per job. */
    async readVerificationEvidence(
      repo: ForgeRepository,
      run: ActionRunState,
      commit: string,
    ): Promise<{ receipt: VerificationReceipt; diagnosis: VerificationDiagnosis | null }> {
      const receipt: VerificationReceipt = {
        commit,
        runId: run.id,
        workflow: "kabiro-verification.yml",
        status: "unknown",
        complete: false,
        jobs: [],
        changes: null,
      };
      const diagnosis = (
        kind: VerificationDiagnosis["kind"],
        summary: string,
      ): VerificationDiagnosis => ({ kind, summary, jobs: [] });
      const unavailable = () =>
        diagnosis(
          "unavailable",
          "Verification failed, but its exact failed-step diagnosis is unavailable. No automatic code correction was started.",
        );
      if (
        run.commitSha !== commit ||
        run.workflowID !== receipt.workflow ||
        run.event !== "pull_request"
      )
        return { receipt, diagnosis: unavailable() };
      receipt.status = mapStatus(run.status);
      let details: JobRes[];
      try {
        const listed = await act<JobRes[]>(repo, `runs/${run.id}/jobs`);
        details = await Promise.all(listed.map((j) => act<JobRes>(repo, `jobs/${j.id}`)));
        receipt.complete =
          listed.length > 0 &&
          TERMINAL.has(run.status) &&
          details.every((d) => {
            const steps = d.steps ?? [];
            return (
              TERMINAL.has(d.status) &&
              steps.length > 0 &&
              steps.every((s) => TERMINAL.has(s.status)) &&
              (run.status !== "success" || d.status === "success" || d.status === "skipped")
            );
          });
        receipt.jobs = details.map((d) => ({
          id: d.id,
          attempt: d.attempt,
          name: clean(d.name, 120),
          status: mapStatus(d.status),
          steps: (d.steps ?? []).map((s) => ({
            number: s.number,
            name: clean(s.name, 120),
            status: mapStatus(s.status),
          })),
        }));
      } catch {
        receipt.complete = false;
        return { receipt, diagnosis: run.status === "failure" ? unavailable() : null };
      }
      if (run.status === "cancelled" || run.status === "skipped")
        return {
          receipt,
          diagnosis: diagnosis(
            run.status,
            `Verification was ${run.status}. No application defect was established.`,
          ),
        };
      if (run.status !== "failure") return { receipt, diagnosis: null };
      if (details.some((j) => !TERMINAL.has(j.status)))
        return {
          receipt,
          diagnosis: diagnosis("pending", "Waiting for the exact Verification jobs to finish."),
        };
      const failed = details.filter((j) => j.status === "failure");
      if (!failed.length) return { receipt, diagnosis: unavailable() };
      try {
        const jobs = await Promise.all(
          failed.map(async (job) => {
            const steps = job.steps ?? [];
            const last = Math.max(0, ...steps.map((s) => s.number));
            const step = steps.find(
              (s) => s.status === "failure" && s.number > 0 && s.number < last,
            );
            const entry = { id: job.id, attempt: job.attempt, name: clean(job.name, 200) };
            if (!step) return entry;
            const res = await transport.response(
              `${actionsPath(repo)}/jobs/${job.id}/logs?attempt=${job.attempt}&step=${step.number}`,
              { headers: { accept: "text/plain" } },
            );
            const output = tailUtf8(sanitizeOutput(await res.text(), credential), 2_400);
            if (!output.trim()) throw new Error("Failed step output is unavailable");
            return { ...entry, step: step.number, stepName: clean(step.name, 200), output };
          }),
        );
        const executionFailed = jobs.some((j) => !("step" in j));
        return {
          receipt,
          diagnosis: {
            kind: executionFailed ? "execution-failed" : "check-failed",
            summary: executionFailed
              ? "Verification could not execute its checks successfully. Inspect the runner or job setup; no automatic code correction was started."
              : `Verification failed in ${excerptBytes(jobs.map((j) => `${j.name}: ${"stepName" in j ? j.stepName : ""}`).join("; "), 850)}.`,
            jobs,
          },
        };
      } catch {
        return { receipt, diagnosis: unavailable() };
      }
    },
    async readVerificationLog(
      repo: ForgeRepository,
      input: { jobID: number; attempt: number; step: number; offset: number },
    ) {
      const res = await transport.response(
        `${actionsPath(repo)}/jobs/${input.jobID}/logs?attempt=${input.attempt}&step=${input.step}`,
        {
          headers: { accept: "text/plain", range: `bytes=${input.offset}-${input.offset + 4095}` },
        },
      );
      const match = res.headers.get("content-range")?.match(/^bytes \d+-(\d+)\/(\d+)$/);
      return {
        output: sanitizeOutput(await res.text(), credential),
        nextOffset: match && Number(match[1]) + 1 < Number(match[2]) ? Number(match[1]) + 1 : null,
      };
    },
  };
}
