import { resolve } from "node:path";
import upstream from "../../upstream.json";
import { runProcess, withSignalCancellation } from "../owned-client-process";

const name = `kabiro-connector-check-${crypto.randomUUID()}`;
const removeContainer = () =>
  runProcess(["docker", "rm", "--force", name], { allowFailure: true }).catch(() => {});
const tmpfs = [
  "/tmp:exec,size=2g",
  "/go:size=2g",
  "/usr/local/bin:exec,size=128m",
  "/run:size=16m",
  "/home/rootless:size=128m",
].flatMap((s) => ["--tmpfs", s]);

await withSignalCancellation(async (signal) => {
  signal.addEventListener("abort", () => void removeContainer(), { once: true });
  try {
    const res = await runProcess(
      [
        "docker",
        "run",
        "--rm",
        "--name",
        name,
        "--cpus",
        "3",
        "--memory",
        "3g",
        "--read-only",
        ...tmpfs,
        "--mount",
        `type=bind,src=${resolve("services/runtime-connector")},dst=/source,readonly`,
        "--workdir",
        "/source",
        "--env",
        "GOCACHE=/tmp/go-build",
        "--env",
        "CGO_ENABLED=1",
        upstream.go.testImage,
        "sh",
        "-ec",
        "go test -p 2 -race ./... && go vet -p 2 ./...",
      ],
      { output: "inherit", signal, allowFailure: true },
    );
    process.exitCode = res.code;
  } finally {
    if (signal.aborted) await removeContainer();
  }
});
