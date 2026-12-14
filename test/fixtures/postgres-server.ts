import postgres from "postgres";
import { runCommand } from "../../scripts/kubernetes/command";

const image =
  "docker.io/library/postgres:16.14-bookworm@sha256:64154d0babcb1741988719e703419af0382b19953706149f9872fbd0f438efa8";
const label = "kabiro.test-postgres";
const orphanNetworkMinAgeMS = 30_000;
export type PostgresIdentity = { owner: string; url: string };
async function docker(args: string[]) {
  const result = await runCommand(["docker", ...args], undefined, {
    timeoutMS: 60_000,
    outputBytes: 1024 * 1024,
  });
  if (result.exitCode !== 0) throw new Error(`Owned test database ${args[0]} failed`);
  return result.stdout.trim();
}
async function isOrphanedTestPostgresNetwork(name: string, candidateOwner: string) {
  const observed = JSON.parse(
    await docker([
      "network",
      "inspect",
      "--format",
      `{"owner":{{json (index .Labels "${label}")}},"created":{{json .Created}},"containers":{{len .Containers}}}`,
      name,
    ]),
  ) as { owner?: string; created?: string; containers?: number };
  const createdMS = Date.parse(observed.created ?? "");
  if (
    observed.owner !== candidateOwner ||
    observed.containers !== 0 ||
    !Number.isFinite(createdMS) ||
    Date.now() - createdMS < orphanNetworkMinAgeMS
  ) {
    return false;
  }
  const existing = await docker([
    "ps",
    "-a",
    "--filter",
    `name=^/${name}$`,
    "--format",
    "{{.Names}}",
  ]);
  return existing.length === 0;
}
async function sweepOrphanedTestPostgresNetworks() {
  let output: string;
  try {
    output = await docker(["network", "ls", "--filter", `label=${label}`, "--format", "{{.Name}}"]);
  } catch {
    // Let network create surface real Docker failures; never block setup on sweep.
    return;
  }
  for (const candidate of output.split("\n")) {
    const name = candidate.trim();
    const match = /^kabiro-test-postgres-([a-f0-9-]{36})$/.exec(name);
    if (!match?.[1]) continue;
    try {
      if (await isOrphanedTestPostgresNetwork(name, match[1])) {
        await docker(["network", "rm", name]);
      }
    } catch {
      // Ignore transient inspect/remove races with parallel test runs.
    }
  }
}
async function verify(identity: PostgresIdentity) {
  if (
    !/^[a-f0-9-]{36}$/.test(identity.owner) ||
    !/^postgresql:\/\/kabiro:owned-test-password@127\.0\.0\.1:\d+\/kabiro$/.test(identity.url)
  )
    throw new Error("Invalid owned test PostgreSQL identity");
  if (
    (await docker([
      "inspect",
      "--format",
      `{{index .Config.Labels "${label}"}}`,
      `kabiro-test-postgres-${identity.owner}`,
    ])) !== identity.owner
  )
    throw new Error("Test PostgreSQL ownership mismatch");
}
async function startOwnedPostgres(owner: string, command = docker, network?: string) {
  const name = `kabiro-test-postgres-${owner}`;
  // Keep the exact intended identity observable even if Docker accepts the
  // create but its acknowledgement times out. Never infer cleanup ownership.
  console.info(`Owned test PostgreSQL intended: ${name}`);
  const args = [
    "run",
    "--detach",
    "--name",
    name,
    "--label",
    `${label}=${owner}`,
    ...(network ? ["--network", network] : []),
    "--env",
    "POSTGRES_USER=kabiro",
    "--env",
    "POSTGRES_PASSWORD=owned-test-password",
    "--env",
    "POSTGRES_DB=kabiro",
    "--tmpfs",
    "/var/lib/postgresql/data",
    "--publish",
    "127.0.0.1::5432",
    image,
    "postgres",
    "-c",
    "max_connections=300",
  ];
  try {
    await command(args);
  } catch (cause) {
    // Docker can accept the deterministic create but lose its acknowledgement.
    // Observe that exact owned, pinned and running resource. Never repeat run.
    let observed: { owner?: string; image?: string; state?: string } | undefined;
    try {
      observed = JSON.parse(
        await command([
          "inspect",
          "--format",
          `{"owner":{{json (index .Config.Labels "${label}")}},"image":{{json .Config.Image}},"state":{{json .State.Status}}}`,
          name,
        ]),
      );
    } catch {
      throw cause;
    }
    if (observed?.owner !== owner || observed.image !== image || observed.state !== "running")
      throw cause;
    console.info(`Owned test PostgreSQL confirmed after lost acknowledgement: ${name}`);
  }
}
export async function ownedPostgresServer() {
  const owner = crypto.randomUUID();
  const name = `kabiro-test-postgres-${owner}`;
  // Reclaim empty orphaned bridge networks left behind by SIGKILLed runs before
  // allocating a new subnet, while never touching any live or stopped container's network.
  await sweepOrphanedTestPostgresNetworks();
  // A fixture owns its network too. Never depend on, repair or reset docker0.
  await docker(["network", "create", "--label", `${label}=${owner}`, name]);
  async function removeNetwork() {
    if (
      (await docker(["network", "inspect", "--format", `{{index .Labels "${label}"}}`, name])) !==
      owner
    )
      throw new Error("Test PostgreSQL network ownership mismatch");
    await docker(["network", "rm", name]);
  }
  try {
    await startOwnedPostgres(owner, docker, name);
  } catch (cause) {
    // Do not erase an uncertain or still-attached resource to make setup pass.
    await removeNetwork().catch(() => {});
    throw cause;
  }
  const port = (await docker(["port", name, "5432/tcp"])).split(":").at(-1);
  const identity = {
    owner,
    url: `postgresql://kabiro:owned-test-password@127.0.0.1:${port}/kabiro`,
  };
  async function dispose() {
    await closeOwnedPostgresServer(identity);
  }
  try {
    const migration = Bun.spawn([process.execPath, "--no-env-file", "packages/db/src/migrate.ts"], {
      env: { ...process.env, DATABASE_URL: identity.url },
      stdout: "ignore",
      stderr: "ignore",
    });
    if (await migration.exited) throw new Error("Owned test baseline migration failed");
    return { identity, dispose };
  } catch (cause) {
    await dispose();
    throw cause;
  }
}
export async function closeOwnedPostgresServer(identity: PostgresIdentity) {
  await verify(identity);
  const name = `kabiro-test-postgres-${identity.owner}`;
  if (
    (await docker(["network", "inspect", "--format", `{{index .Labels "${label}"}}`, name])) !==
    identity.owner
  )
    throw new Error("Test PostgreSQL network ownership mismatch");
  try {
    await docker(["rm", "--force", name]);
  } finally {
    await docker(["network", "rm", name]);
  }
}
export async function resolveTestPostgres(): Promise<{
  identity: PostgresIdentity;
  dispose: () => Promise<void>;
}> {
  const inherited = process.env["KABIRO_TEST_POSTGRES"];
  if (inherited) return { identity: JSON.parse(inherited), dispose: async () => {} };
  return ownedPostgresServer();
}

export async function ownedTestDatabase(
  identity: PostgresIdentity,
  id: string,
  retained = false,
  template: "kabiro" | "template0" = "kabiro",
) {
  await verify(identity);
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error("Invalid test database identity");
  const name = `owned_${id.replaceAll("-", "")}`;
  // Do not connect to the template itself while cloning it.
  const admin = postgres(identity.url.replace(/\/kabiro$/, "/postgres"), { max: 1 });
  try {
    if (retained) {
      const [existing] = await admin<
        { name: string }[]
      >`SELECT datname AS name FROM pg_database WHERE datname=${name}`;
      if (!existing) throw new Error("Retained owned test database is missing");
    } else {
      // Serialize template cloning across parallel controller workers sharing one server.
      const lockKey = template === "kabiro" ? 90421001 : 90421002;
      await admin`SELECT pg_advisory_lock(${lockKey})`;
      try {
        await admin.unsafe(`CREATE DATABASE ${name} TEMPLATE ${template}`);
      } finally {
        await admin`SELECT pg_advisory_unlock(${lockKey})`.catch(() => {
          // Closing the single-connection admin client in outer finally releases the session lock.
        });
      }
    }
  } finally {
    await admin.end();
  }
  return {
    url: identity.url.replace(/\/kabiro$/, `/${name}`),
    network: `kabiro-test-postgres-${identity.owner}`,
    async dispose() {
      await verify(identity);
      const admin = postgres(identity.url.replace(/\/kabiro$/, "/postgres"), { max: 1 });
      try {
        await admin.unsafe(`DROP DATABASE ${name} WITH (FORCE)`);
      } finally {
        await admin.end();
      }
    },
  };
}
