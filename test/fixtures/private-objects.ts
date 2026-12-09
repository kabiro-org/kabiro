import { randomBytes } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createPrivateObjects,
  objectDigest,
  type PrivateObjects,
} from "../../apps/kabiro/src/platform/storage/objects";
import imagePins from "../../deploy/helm/kabiro/image-pins.json";

export function memoryPrivateObjects(): PrivateObjects & { blobs: Map<string, Uint8Array> } {
  const blobs = new Map<string, Uint8Array>();
  const modified = new Map<string, Date>();
  return {
    blobs,
    async put(key, data) {
      const previous = blobs.get(key);
      if (previous && objectDigest(previous) !== objectDigest(data))
        throw new Error("Stored object does not match its immutable content");
      blobs.set(key, data.slice());
      if (!modified.has(key)) modified.set(key, new Date());
    },
    async putNew(key, data) {
      if (blobs.has(key)) throw new Error("File write could not be confirmed");
      blobs.set(key, data.slice());
      modified.set(key, new Date());
    },
    async read(key) {
      const data = blobs.get(key);
      if (!data) throw new Error("Owned object absent");
      return data.slice();
    },
    async remove(key) {
      blobs.delete(key);
      modified.delete(key);
    },
    async open(key, range) {
      const data = blobs.get(key);
      if (!data) return new Response(null, { status: 404 });
      if (range)
        return new Response(data.slice(range.start, range.end + 1), {
          status: 206,
          headers: {
            "content-length": String(range.end - range.start + 1),
            "content-range": `bytes ${range.start}-${range.end}/${data.length}`,
          },
        });
      return new Response(data.slice(), { headers: { "content-length": String(data.length) } });
    },
    async list(prefix) {
      return [...blobs.keys()]
        .filter((key) => key.startsWith(prefix))
        .sort()
        .map((key) => ({ key, lastModified: modified.get(key) ?? new Date() }));
    },
    async listPage(prefix, continuationToken) {
      const all = [...blobs.keys()]
        .filter((key) => key.startsWith(prefix))
        .sort()
        .map((key) => ({ key, lastModified: modified.get(key) ?? new Date() }));
      const offset = continuationToken ? Number.parseInt(continuationToken, 10) : 0;
      const entries = all.slice(offset, offset + 1000);
      const nextOffset = offset + entries.length;
      return {
        entries,
        ...(nextOffset < all.length ? { nextContinuationToken: String(nextOffset) } : {}),
      };
    },
  };
}

const attachmentS3Image = imagePins.garage;

async function docker(...args: string[]) {
  const child = Bun.spawn(["docker", ...args], { stdout: "pipe", stderr: "pipe" });
  const [output, error, status] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (status) throw new Error(`Owned attachment S3 ${args[0]} failed: ${error.slice(-1000)}`);
  return output.trim();
}

export async function ownedAttachmentS3(resumeOwner?: string, parentOwnsCleanup = false) {
  if (resumeOwner && !/^[a-f0-9-]{36}$/.test(resumeOwner))
    throw new Error("Invalid owned attachment S3 identity");
  if (parentOwnsCleanup && !resumeOwner)
    throw new Error("Parent-owned cleanup requires the parent's exact S3 identity");
  const id = resumeOwner ?? crypto.randomUUID();
  const name = `kabiro-attachment-proof-${id}`;
  const directory = join(tmpdir(), name);
  console.info(`Owned attachment S3 intended: ${name}`);
  let key = `GK${randomBytes(16).toString("hex")}`;
  let secret = randomBytes(32).toString("hex");
  const saved = new Map<string, string | undefined>();
  let created = false;
  let networkCreated = false;
  async function dispose() {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    if (created && !parentOwnsCleanup) {
      const owner = await docker(
        "inspect",
        "--format",
        '{{index .Config.Labels "kabiro.attachment-proof"}}',
        name,
      );
      if (owner !== id) throw new Error("Refusing to remove an unowned S3 proof container");
      await docker("rm", "-f", name);
    }
    if (networkCreated && !parentOwnsCleanup) {
      const owner = await docker(
        "network",
        "inspect",
        "--format",
        '{{index .Labels "kabiro.attachment-proof"}}',
        name,
      );
      if (owner !== id) throw new Error("Refusing to remove an unowned S3 proof network");
      await docker("network", "rm", name);
    }
    if (!parentOwnsCleanup) await rm(directory, { recursive: true, force: true });
  }
  try {
    if (resumeOwner) {
      // Explicit recovery of one recorded fixture create, never discovery or
      // adoption of the operator's bucket. Do not print its ephemeral keys.
      const observed = JSON.parse(
        await docker(
          "inspect",
          "--format",
          '{"owner":{{json (index .Config.Labels "kabiro.attachment-proof")}},"image":{{json .Config.Image}},"state":{{json .State.Status}},"env":{{json .Config.Env}}}',
          name,
        ),
      ) as { owner: string; image: string; state: string; env: string[] };
      if (
        observed.owner !== id ||
        observed.image !== attachmentS3Image ||
        observed.state !== "running"
      )
        throw new Error("Recorded attachment fixture identity or state differs");
      const setting = (name: string) =>
        observed.env.find((value) => value.startsWith(`${name}=`))?.slice(name.length + 1);
      const recordedKey = setting("GARAGE_DEFAULT_ACCESS_KEY"),
        recordedSecret = setting("GARAGE_DEFAULT_SECRET_KEY");
      if (!recordedKey?.match(/^GK[a-f0-9]{32}$/) || !recordedSecret?.match(/^[a-f0-9]{64}$/))
        throw new Error("Recorded attachment fixture credentials are unavailable");
      key = recordedKey;
      secret = recordedSecret;
      created = true;
      networkCreated = true;
      console.info(`Owned attachment S3 recovered without another create: ${name}`);
    } else {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await docker("network", "create", "--label", `kabiro.attachment-proof=${id}`, name);
      networkCreated = true;
      const configuration = join(directory, "garage.toml");
      await writeFile(
        configuration,
        `metadata_dir="/tmp/meta"\ndata_dir="/tmp/data"\ndb_engine="sqlite"\nreplication_factor=1\nrpc_bind_addr="127.0.0.1:3901"\nrpc_public_addr="127.0.0.1:3901"\nrpc_secret="${randomBytes(32).toString("hex")}"\n[s3_api]\ns3_region="garage"\napi_bind_addr="0.0.0.0:3900"\nroot_domain=".s3.garage.localhost"\n`,
        { mode: 0o600 },
      );
      await docker(
        "create",
        "--name",
        name,
        "--network",
        name,
        "--label",
        `kabiro.attachment-proof=${id}`,
        "-p",
        "127.0.0.1::3900",
        "-v",
        `${configuration}:/etc/garage.toml:ro`,
        "-e",
        `GARAGE_DEFAULT_ACCESS_KEY=${key}`,
        "-e",
        `GARAGE_DEFAULT_SECRET_KEY=${secret}`,
        "-e",
        "GARAGE_DEFAULT_BUCKET=kabiro-attachments",
        attachmentS3Image,
        "/garage",
        "server",
        "--single-node",
        "--default-bucket",
      );
      created = true;
      console.info(`Owned attachment S3 created: ${name}`);
      await docker("start", name);
      console.info(`Owned attachment S3 started: ${name}`);
    }
    const port = (await docker("port", name, "3900/tcp")).split(":").at(-1);
    const endpoint = `http://127.0.0.1:${port}`;
    const env = {
      KABIRO_OBJECT_S3_ENDPOINT: endpoint,
      KABIRO_OBJECT_S3_BUCKET: "kabiro-attachments",
      KABIRO_OBJECT_S3_REGION: "garage",
      KABIRO_OBJECT_S3_ACCESS_KEY_ID: key,
      KABIRO_OBJECT_S3_SECRET_ACCESS_KEY: secret,
    };
    for (const [name, value] of Object.entries(env)) {
      saved.set(name, process.env[name]);
      process.env[name] = value;
    }
    const deadline = Date.now() + 30_000;
    let ready = false;
    while (Date.now() < deadline) {
      try {
        await fetch(endpoint, { signal: AbortSignal.timeout(1000) });
        ready = true;
        break;
      } catch {
        await Bun.sleep(100);
      }
    }
    if (!ready) throw new Error("Owned attachment S3 did not start");
    return { owner: id, endpoint, image: attachmentS3Image, dispose };
  } catch (cause) {
    await dispose();
    throw cause;
  }
}

// Explicit native lane only. Use the installation's existing private store,
// with exact test-owned content keys. Never print or persist its credentials.
export async function retainedArchiveObjects(namespace: string) {
  if (!/^[a-z0-9-]+$/.test(namespace))
    throw new Error("Explicit archive fixture namespace required");
  async function kubernetes(args: string[]) {
    const child = Bun.spawn(["kubectl", ...args], { stdout: "pipe", stderr: "pipe" });
    const [stdout, status] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    if (status) throw new Error("Archive fixture Kubernetes read failed");
    return JSON.parse(stdout);
  }
  const deployment = await kubernetes([
    "get",
    "deployment",
    "kabiro",
    "-n",
    namespace,
    "-o",
    "json",
  ]);
  const env = deployment.spec.template.spec.containers.find(
    (container: { name: string }) => container.name === "kabiro",
  )?.env;
  const credentials: Record<string, string> = {};
  for (const name of ["KABIRO_OBJECT_S3_ACCESS_KEY_ID", "KABIRO_OBJECT_S3_SECRET_ACCESS_KEY"]) {
    const ref = env?.find((entry: { name: string }) => entry.name === name)?.valueFrom
      ?.secretKeyRef;
    if (!ref) throw new Error("Existing private object credential reference is unavailable");
    const secret = await kubernetes(["get", "secret", ref.name, "-n", namespace, "-o", "json"]);
    credentials[name] = Buffer.from(secret.data[ref.key], "base64").toString();
  }
  const forward = Bun.spawn(
    [
      "kubectl",
      "port-forward",
      "-n",
      namespace,
      "service/kabiro-objects",
      ":3900",
      "--address=127.0.0.1",
    ],
    { stdout: "pipe", stderr: "ignore" },
  );
  const reader = forward.stdout.getReader();
  let port: string | undefined;
  try {
    const timeout = AbortSignal.timeout(15_000);
    let output = "";
    while (!port) {
      timeout.throwIfAborted();
      const next = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) =>
          timeout.addEventListener(
            "abort",
            () => reject(new Error("Archive object forward timed out")),
            { once: true },
          ),
        ),
      ]);
      if (next.done) throw new Error("Archive object forward ended");
      output += new TextDecoder().decode(next.value);
      port = /Forwarding from 127\.0\.0\.1:(\d+)/.exec(output)?.[1];
      if (output.length > 4096) throw new Error("Archive forward output exceeds fixture bound");
    }
  } catch (cause) {
    forward.kill();
    await forward.exited;
    throw cause;
  } finally {
    reader.releaseLock();
  }
  const values = {
    ...credentials,
    KABIRO_OBJECT_S3_BUCKET: "kabiro",
    KABIRO_OBJECT_S3_REGION: "garage",
    KABIRO_OBJECT_S3_ENDPOINT: `http://127.0.0.1:${port}`,
  };
  const previous = new Map(Object.keys(values).map((key) => [key, process.env[key]]));
  Object.assign(process.env, values);
  const base = createPrivateObjects();
  const owned = new Map<string, string>();
  const objects: PrivateObjects = {
    ...base,
    async put(key, bytes, type) {
      if (!key.startsWith("session-archives/v1/"))
        throw new Error("Archive fixture write outside owned prefix");
      const hash = objectDigest(bytes);
      if (owned.has(key) && owned.get(key) !== hash)
        throw new Error("Archive fixture identity changed");
      owned.set(key, hash);
      await base.put(key, bytes, type);
    },
  };
  return {
    objects,
    async dispose() {
      try {
        for (const [key, hash] of owned) {
          if (objectDigest(await base.read(key)) !== hash)
            throw new Error("Archive fixture cleanup ownership differs");
          await base.remove(key);
        }
      } finally {
        for (const [key, value] of previous) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
        forward.kill();
        await forward.exited;
      }
    },
  };
}
