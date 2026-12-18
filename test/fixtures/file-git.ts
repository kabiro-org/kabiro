async function runGit(args: string[]) {
  const proc = Bun.spawn(["git", ...args], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

export async function readRepositoryFileAtRevision(
  repositoryURL: string,
  revision: string,
  path: string,
) {
  const source = new URL(repositoryURL);
  if (
    source.protocol !== "file:" ||
    !/^[0-9a-f]{40,64}$/.test(revision) ||
    path.startsWith("/") ||
    path.split("/").some((segment) => !segment || segment === "." || segment === "..")
  )
    throw new Error("Repository file request is invalid");
  const { stdout, stderr, exitCode } = await runGit([
    "-C",
    decodeURIComponent(source.pathname),
    "show",
    `${revision}:${path}`,
  ]);
  if (exitCode !== 0) throw new Error(stderr.trim() || `Repository file ${path} does not exist`);
  return stdout;
}
