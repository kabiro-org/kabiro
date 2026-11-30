import { chmod, lstat, mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";
import imagePins from "../../deploy/helm/kabiro/image-pins.json";
import { bootstrapOpenBao } from "./openbao-bootstrap";

const identitySchema = z
  .object({
    owner: z.uuid(),
    port: z.number().int().min(1024).max(65535),
    uid: z.number().int().nonnegative().optional(),
    gid: z.number().int().nonnegative().optional(),
  })
  .strict()
  .refine((value) => (value.uid === undefined) === (value.gid === undefined));

// Only the source-development launcher supervises a host Docker service.
// Installed Factory uses the same bootstrap protocol against its Kubernetes Service.
export async function localOpenBao(stateDirectory: string) {
  const directory = resolve(await realpath(stateDirectory), "openbao");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  if ((await realpath(directory)) !== directory)
    throw new Error("OpenBao state must not be redirected");
  const identityFile = resolve(directory, "identity.json");
  const existing = await lstat(identityFile).catch((cause: unknown) => {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw cause;
  });
  if (existing && !existing.isFile()) throw new Error("Invalid OpenBao identity file");
  if (!existing) {
    const listener = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    try {
      await writeFile(
        identityFile,
        JSON.stringify({
          owner: crypto.randomUUID(),
          port: listener.port,
          uid: process.getuid?.() ?? 0,
          gid: process.getgid?.() ?? 0,
        }),
        { mode: 0o600, flag: "wx" },
      );
    } finally {
      await listener.stop(true);
    }
  }
  const identity = identitySchema.parse(JSON.parse(await readFile(identityFile, "utf8")));
  // Older identities retain their original root profile. Do not silently chown
  // retained ciphertext or replace a retained container to adopt a new owner.
  const runtimeUser = `${identity.uid ?? 0}:${identity.gid ?? 0}`;
  const container = `factory-openbao-${identity.owner}`;
  const volume = `${container}-data`;
  async function command(args: string[], input?: string, env?: Record<string, string>) {
    const child = Bun.spawn(args, {
      env: { ...process.env, ...env },
      stdin: input === undefined ? "ignore" : "pipe",
      stdout: "pipe",
      stderr: "ignore",
    });
    if (input !== undefined && child.stdin) {
      child.stdin.write(input);
      child.stdin.end();
    }
    const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
    const [output, code] = await Promise.all([
      new Response(child.stdout).text(),
      child.exited,
    ]).finally(() => clearTimeout(timer));
    if (code !== 0)
      throw new Error(`OpenBao local ${args[0]} operation failed. Sensitive output suppressed.`);
    return output.trim();
  }
  const docker = (...args: string[]) => command(["docker", ...args]);
  async function owned(kind: "container" | "volume", name: string) {
    const ids = await docker(
      kind === "container" ? "ps" : "volume",
      ...(kind === "container"
        ? ["--all", "--filter", `name=^${name}$`, "--format", "{{.Names}}"]
        : ["ls", "--filter", `name=^${name}$`, "--format", "{{.Name}}"]),
    );
    if (!ids) return false;
    const found = await docker(
      kind,
      "inspect",
      "--format",
      kind === "container"
        ? '{{index .Config.Labels "factory.openbao-owner"}}'
        : '{{index .Labels "factory.openbao-owner"}}',
      name,
    );
    if (found !== identity.owner) throw new Error("OpenBao local ownership conflict");
    return true;
  }
  const configDirectory = resolve(directory, "config");
  await mkdir(configDirectory, { recursive: true, mode: 0o700 });
  const certificate = resolve(configDirectory, "tls.crt");
  const key = resolve(configDirectory, "tls.key");
  if (!(await lstat(certificate).catch(() => undefined))) {
    await command([
      "mkcert",
      "-cert-file",
      certificate,
      "-key-file",
      key,
      "localhost",
      "127.0.0.1",
    ]);
    await chmod(key, 0o600);
  }
  const config = {
    storage: { raft: { path: "/bao/data", node_id: identity.owner } },
    api_addr: "https://127.0.0.1:8200",
    cluster_addr: "https://127.0.0.1:8201",
    listener: {
      tcp: {
        address: "0.0.0.0:8200",
        tls_cert_file: "/bao/config/tls.crt",
        tls_key_file: "/bao/config/tls.key",
      },
    },
    ui: false,
  };
  async function writeConfig(value: unknown) {
    const temporary = resolve(configDirectory, `config.${crypto.randomUUID()}`);
    await writeFile(temporary, JSON.stringify(value), { mode: 0o600, flag: "wx" });
    await rename(temporary, resolve(configDirectory, "config.json"));
  }
  await writeConfig(config);
  const address = `https://127.0.0.1:${identity.port}`;
  const caFile = resolve(await command(["mkcert", "-CAROOT"]), "rootCA.pem");

  async function start() {
    if (!(await owned("volume", volume))) {
      await docker(
        "volume",
        "create",
        "--label",
        `factory.openbao-owner=${identity.owner}`,
        volume,
      );
      // Only a freshly created, exactly labelled volume receives initialization.
      // The service itself stays capability-free and reads its private host
      // configuration as the recorded owner, not root with DAC bypass grants.
      if (!(await owned("volume", volume)))
        throw new Error("Fresh OpenBao volume ownership is unconfirmed");
      await docker(
        "run",
        "--rm",
        "--network",
        "none",
        "--user",
        "0:0",
        "--cap-drop",
        "ALL",
        "--cap-add",
        "CHOWN",
        "--cap-add",
        "DAC_OVERRIDE",
        "--cap-add",
        "FOWNER",
        "--read-only",
        "--security-opt",
        "no-new-privileges",
        "--mount",
        `type=volume,source=${volume},target=/bao/data`,
        "--entrypoint",
        "/bin/sh",
        imagePins.openbao,
        "-ec",
        'chown "$1" /bao/data; chmod 0700 /bao/data',
        "owned-openbao-volume",
        runtimeUser,
      );
    }
    if (await owned("container", container)) {
      const currentUser = await docker("inspect", "--format", "{{.Config.User}}", container);
      if (currentUser !== runtimeUser)
        throw new Error("OpenBao runtime user differs from its retained identity");
      const image = await docker("inspect", "--format", "{{.Config.Image}}", container);
      if (image !== imagePins.openbao) {
        await docker("pull", imagePins.openbao);
        await docker("stop", container);
        await docker("rm", container);
      }
    }
    if (!(await owned("container", container))) {
      const dataOwner = await docker(
        "run",
        "--rm",
        "--network",
        "none",
        "--user",
        "0:0",
        "--cap-drop",
        "ALL",
        "--read-only",
        "--mount",
        `type=volume,source=${volume},target=/bao/data,readonly`,
        "--entrypoint",
        "/bin/sh",
        imagePins.openbao,
        "-ec",
        "stat -c '%u:%g' /bao/data",
      );
      if (dataOwner !== runtimeUser || !(await owned("volume", volume)))
        throw new Error("OpenBao data ownership differs; retained data was not changed");
      await docker(
        "run",
        "--detach",
        "--name",
        container,
        "--label",
        `factory.openbao-owner=${identity.owner}`,
        "--user",
        runtimeUser,
        "--cap-drop",
        "ALL",
        "--memory",
        "512m",
        "--memory-swap",
        "512m",
        "--security-opt",
        "no-new-privileges",
        "--read-only",
        "--tmpfs",
        "/tmp:rw,noexec,nosuid,size=16m",
        "--mount",
        `type=bind,source=${configDirectory},target=/bao/config,readonly`,
        "--mount",
        `type=volume,source=${volume},target=/bao/data`,
        "--publish",
        `127.0.0.1:${identity.port}:8200`,
        "--entrypoint",
        "/usr/bin/bao",
        imagePins.openbao,
        "server",
        "-config=/bao/config/config.json",
      );
    } else await docker("start", container);
    const credentials = await bootstrapOpenBao({ directory, address, caFile });
    return {
      KABIRO_OPENBAO_URL: address,
      KABIRO_OPENBAO_TOKEN_FILE: credentials.tokenFile,
      KABIRO_OPENBAO_MOUNT: "factory",
      KABIRO_OPENBAO_CA_FILE: caFile,
    };
  }
  return {
    start,
    container,
    volume,
    directory,
    async dispose() {
      if (await owned("container", container)) await docker("rm", "--force", container);
      if (await owned("volume", volume)) await docker("volume", "rm", volume);
    },
  };
}
