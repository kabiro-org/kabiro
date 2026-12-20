import { resolve } from "node:path";
import upstream from "../../upstream.json";

const name = `kabiro-connector-check-${crypto.randomUUID()}`;
const removeContainer = () =>
  Bun.spawn(["docker", "rm", "--force", name], { stdout: "ignore", stderr: "ignore" }).exited;
const tmpfs = [
  "/tmp:exec,size=2g",
  "/go:size=2g",
  "/usr/local/bin:exec,size=128m",
  "/run:size=16m",
  "/home/rootless:size=128m",
].flatMap((s) => ["--tmpfs", s]);

const child = Bun.spawn(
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
  { stdout: "inherit", stderr: "inherit" },
);

let interrupted: number | undefined;
const onSignal = (code: number) => () => {
  interrupted ??= code;
  void removeContainer().finally(() => {
    if (child.exitCode === null) child.kill("SIGKILL");
  });
};
const [onInt, onTerm] = [onSignal(130), onSignal(143)];
process.once("SIGINT", onInt);
process.once("SIGTERM", onTerm);

try {
  process.exitCode = interrupted ?? (await child.exited);
} finally {
  process.off("SIGINT", onInt);
  process.off("SIGTERM", onTerm);
  if (interrupted !== undefined) await removeContainer();
}
