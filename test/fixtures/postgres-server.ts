import postgres from "postgres";
import imagePins from "../../deploy/helm/kabiro/image-pins.json";
import { runCommand, runProcess } from "../../scripts/kubernetes/command";

type PostgresIdentity = { owner: string; url: string };

async function docker(args: string[]) {
  const result = await runCommand(["docker", ...args], undefined, {
    timeoutMS: 60_000,
    outputBytes: 1024 * 1024,
  });
  if (result.exitCode !== 0) throw new Error(`Owned test database ${args[0]} failed`);
  return result.stdout.trim();
}

async function withAdmin<T>(url: string, fn: (admin: postgres.Sql) => Promise<T>): Promise<T> {
  const admin = postgres(url.replace(/\/kabiro$/, "/postgres"), { max: 1 });
  try {
    return await fn(admin);
  } finally {
    await admin.end();
  }
}

export async function ownedPostgresServer() {
  const owner = crypto.randomUUID();
  const name = `kabiro-test-postgres-${owner}`;
  await docker(
    `run --detach --rm --name ${name} --label kabiro.test-postgres=${owner} --env POSTGRES_USER=kabiro --env POSTGRES_PASSWORD=owned-test-password --env POSTGRES_DB=kabiro --tmpfs /var/lib/postgresql --publish 127.0.0.1::5432 ${imagePins.postgres} postgres -c max_connections=300`.split(
      " ",
    ),
  );
  const port = (await docker(["port", name, "5432/tcp"])).split(":").at(-1);
  const identity = {
    owner,
    url: `postgresql://kabiro:owned-test-password@127.0.0.1:${port}/kabiro`,
  };
  const dispose = async () => void (await docker(["rm", "--force", name]).catch(() => {}));
  try {
    const migration = await runProcess(
      [process.execPath, "--no-env-file", "packages/db/src/migrate.ts"],
      { env: { ...process.env, DATABASE_URL: identity.url }, stdout: "ignore", stderr: "ignore" },
    );
    if (migration.exitCode) throw new Error("Owned test baseline migration failed");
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
  return inherited
    ? { identity: JSON.parse(inherited), dispose: async () => {} }
    : ownedPostgresServer();
}

export async function ownedTestDatabase(
  identity: PostgresIdentity,
  id: string,
  template: "kabiro" | "template0" = "kabiro",
) {
  if (
    !/^[a-f0-9-]{36}$/.test(identity.owner) ||
    !/^postgresql:\/\/kabiro:owned-test-password@127\.0\.0\.1:\d+\/kabiro$/.test(identity.url)
  )
    throw new Error("Invalid owned test PostgreSQL identity");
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
    dispose: () =>
      withAdmin(identity.url, (admin) => admin.unsafe(`DROP DATABASE ${name} WITH (FORCE)`)),
  };
}
