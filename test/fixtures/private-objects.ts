import { randomBytes } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { objectDigest, type PrivateObjects } from "../../apps/kabiro/src/platform/storage/objects";
import imagePins from "../../deploy/helm/kabiro/image-pins.json";
import { applyEnv, spawnText } from "./integration-helpers";
import { eventually } from "./kabiro-process";

export function memoryPrivateObjects(): PrivateObjects & { blobs: Map<string, Uint8Array> } {
  const [blobs, modified] = [new Map<string, Uint8Array>(), new Map<string, Date>()];
  const listEntries = (prefix: string) =>
    [...blobs.keys()]
      .filter((k) => k.startsWith(prefix))
      .sort()
      .map((key) => ({ key, lastModified: modified.get(key) ?? new Date() }));
  return {
    blobs,
    async put(key, data) {
      const prev = blobs.get(key);
      if (prev && objectDigest(prev) !== objectDigest(data))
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
      return range
        ? new Response(data.slice(range.start, range.end + 1), {
            status: 206,
            headers: {
              "content-length": String(range.end - range.start + 1),
              "content-range": `bytes ${range.start}-${range.end}/${data.length}`,
            },
          })
        : new Response(data.slice(), { headers: { "content-length": String(data.length) } });
    },
    list: async (prefix) => listEntries(prefix),
    async listPage(prefix, continuationToken) {
      const all = listEntries(prefix);
      const offset = continuationToken ? Number.parseInt(continuationToken, 10) : 0;
      const entries = all.slice(offset, offset + 1000);
      return {
        entries,
        ...(offset + entries.length < all.length
          ? { nextContinuationToken: String(offset + entries.length) }
          : {}),
      };
    },
  };
}

const docker = async (...args: string[]) => {
  const { stdout, stderr, exitCode } = await spawnText(["docker", ...args]);
  if (exitCode !== 0)
    throw new Error(`Owned attachment S3 ${args[0]} failed: ${stderr.slice(-1000)}`);
  return stdout.trim();
};

export async function ownedAttachmentS3() {
  const id = crypto.randomUUID();
  const name = `kabiro-attachment-proof-${id}`;
  const directory = join(tmpdir(), name);
  const [key, secret] = [`GK${randomBytes(16).toString("hex")}`, randomBytes(32).toString("hex")];
  let restoreEnv: (() => void) | undefined;
  let [created, networkCreated] = [false, false];
  const removeOwned = async (kind: "container" | "network") => {
    const net = kind === "network";
    const fmt = net
      ? '{{index .Labels "kabiro.attachment-proof"}}'
      : '{{index .Config.Labels "kabiro.attachment-proof"}}';
    if (
      (await docker(...(net ? ["network", "inspect"] : ["inspect"]), "--format", fmt, name)) !== id
    )
      throw new Error(`Refusing to remove an unowned S3 proof ${kind}`);
    await docker(...(net ? ["network", "rm"] : ["rm", "-f"]), name);
  };
  async function dispose() {
    restoreEnv?.();
    restoreEnv = undefined;
    if (created) await removeOwned("container");
    if (networkCreated) await removeOwned("network");
    await rm(directory, { recursive: true, force: true });
  }
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await docker("network", "create", "--label", `kabiro.attachment-proof=${id}`, name);
    networkCreated = true;
    const cfg = join(directory, "garage.toml");
    await writeFile(
      cfg,
      `metadata_dir="/tmp/meta"\ndata_dir="/tmp/data"\ndb_engine="sqlite"\nreplication_factor=1\nrpc_bind_addr="127.0.0.1:3901"\nrpc_public_addr="127.0.0.1:3901"\nrpc_secret="${randomBytes(32).toString("hex")}"\n[s3_api]\ns3_region="garage"\napi_bind_addr="0.0.0.0:3900"\nroot_domain=".s3.garage.localhost"\n`,
      { mode: 0o600 },
    );
    await docker(
      ...`create --name ${name} --network ${name} --label kabiro.attachment-proof=${id} -p 127.0.0.1::3900 -v ${cfg}:/etc/garage.toml:ro -e GARAGE_DEFAULT_ACCESS_KEY=${key} -e GARAGE_DEFAULT_SECRET_KEY=${secret} -e GARAGE_DEFAULT_BUCKET=kabiro-attachments ${imagePins.garage} /garage server --single-node --default-bucket`.split(
        " ",
      ),
    );
    created = true;
    await docker("start", name);
    const endpoint = `http://127.0.0.1:${(await docker("port", name, "3900/tcp")).split(":").at(-1)}`;
    restoreEnv = applyEnv({
      KABIRO_OBJECT_S3_ENDPOINT: endpoint,
      KABIRO_OBJECT_S3_BUCKET: "kabiro-attachments",
      KABIRO_OBJECT_S3_REGION: "garage",
      KABIRO_OBJECT_S3_ACCESS_KEY_ID: key,
      KABIRO_OBJECT_S3_SECRET_ACCESS_KEY: secret,
    });
    await eventually(
      () =>
        fetch(endpoint, { signal: AbortSignal.timeout(1000) }).then(
          () => true,
          () => false,
        ),
      Boolean,
      "Owned attachment S3 did not start",
      30_000,
    );
    return { owner: id, endpoint, image: imagePins.garage, dispose };
  } catch (cause) {
    await dispose();
    throw cause;
  }
}
