import postgres from "postgres";
import imagePins from "../../deploy/helm/kabiro/image-pins.json";
import { runCommand } from "../../scripts/kubernetes/command";

const image = imagePins.postgres;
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

async function assertOwnedNetwork(name: string, owner: string) {
  const observed = await docker([
    "network",
    "inspect",
    "--format",
    `{{index .Labels "${label}"}}`,
    name,
  ]);
  if (observed !== owner) throw new Error("Test PostgreSQL network ownership mismatch");
}

async function withAdmin<T>(url: string, fn: (admin: postgres.Sql) => Promise<T>): Promise<T> {
  const admin = postgres(url.replace(/\/kabiro$/, "/postgres"), { max: 1 });
  try {
    return await fn(admin);
  } finally {
    await admin.end();
  }
}

async function sweepOrphanedTestPostgresNetworks() {
  let output: string;
  try {
    output = await docker(["network", "ls", "--filter", `label=${label}`, "--format", "{{.Name}}"]);
  } catch {
    return;
  }
  for (const candidate of output.split("\n")) {
    const name = candidate.trim();
    const match = /^kabiro-test-postgres-([a-f0-9-]{36})$/.exec(name);
    if (!match?.[1]) continue;
    try {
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
        observed.owner !== match[1] ||
        observed.containers !== 0 ||
        !Number.isFinite(createdMS) ||
        Date.now() - createdMS < orphanNetworkMinAgeMS
      )
        continue;
      const existing = await docker([
        "ps",
        "-a",
        "--filter",
        `name=^/${name}$`,
        "--format",
        "{{.Names}}",
      ]);
      if (existing.length === 0) await docker(["network", "rm", name]);
    } catch {
      /* Ignore transient inspect/remove races with parallel test runs. */
    }
  }
}

async function verify(identity: PostgresIdentity) {
  if (
    !/^[a-f0-9-]{36}$/.test(identity.owner) ||
    !/^postgresql:\/\/kabiro:owned-test-password@127\.0\.0\.1:\d+\/kabiro$/.test(identity.url)
  )
    throw new Error("Invalid owned test PostgreSQL identity");
  const owner = await docker([
    "inspect",
    "--format",
    `{{index .Config.Labels "${label}"}}`,
    `kabiro-test-postgres-${identity.owner}`,
  ]);
  if (owner !== identity.owner) throw new Error("Test PostgreSQL ownership mismatch");
}

async function startOwnedPostgres(owner: string, network: string) {
  const name = `kabiro-test-postgres-${owner}`;
  console.info(`Owned test PostgreSQL intended: ${name}`);
  const args = [
    "run",
    "--detach",
    "--name",
    name,
    "--label",
    `${label}=${owner}`,
    "--network",
    network,
    "--env",
    "POSTGRES_USER=kabiro",
    "--env",
    "POSTGRES_PASSWORD=owned-test-password",
    "--env",
    "POSTGRES_DB=kabiro",
    "--tmpfs",
    "/var/lib/postgresql",
    "--publish",
    "127.0.0.1::5432",
    image,
    "postgres",
    "-c",
    "max_connections=300",
  ];
  try {
    await docker(args);
  } catch (cause) {
    let observed: { owner?: string; image?: string; state?: string } | undefined;
    try {
      observed = JSON.parse(
        await docker([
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
  await sweepOrphanedTestPostgresNetworks();
  await docker(["network", "create", "--label", `${label}=${owner}`, name]);
  try {
    await startOwnedPostgres(owner, name);
  } catch (cause) {
    await assertOwnedNetwork(name, owner)
      .then(() => docker(["network", "rm", name]))
      .catch(() => {});
    throw cause;
  }
  const port = (await docker(["port", name, "5432/tcp"])).split(":").at(-1);
  const identity = {
    owner,
    url: `postgresql://kabiro:owned-test-password@127.0.0.1:${port}/kabiro`,
  };
  async function dispose() {
    await verify(identity);
    await assertOwnedNetwork(name, identity.owner);
    try {
      await docker(["rm", "--force", name]);
    } finally {
      await docker(["network", "rm", name]);
    }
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
  template: "kabiro" | "template0" = "kabiro",
) {
  await verify(identity);
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error("Invalid test database identity");
  const name = `owned_${id.replaceAll("-", "")}`;
  await withAdmin(identity.url, async (admin) => {
    const lockKey = template === "kabiro" ? 90421001 : 90421002;
    await admin`SELECT pg_advisory_lock(${lockKey})`;
    try {
      await admin.unsafe(`CREATE DATABASE ${name} TEMPLATE ${template}`);
    } finally {
      await admin`SELECT pg_advisory_unlock(${lockKey})`.catch(() => {});
    }
  });
  return {
    url: identity.url.replace(/\/kabiro$/, `/${name}`),
    network: `kabiro-test-postgres-${identity.owner}`,
    async dispose() {
      await verify(identity);
      await withAdmin(identity.url, (admin) => admin.unsafe(`DROP DATABASE ${name} WITH (FORCE)`));
    },
  };
}
