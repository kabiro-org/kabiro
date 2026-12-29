import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";
import { nativeRuntimeArchitecture } from "../../coding/runtime/substrate-control";

const platform = z.enum(["linux/amd64", "linux/arm64"]);
const pinned = z.string().regex(/^[a-zA-Z0-9._:/-]+@sha256:[a-f0-9]{64}$/);
const starterImagesSchema = z.strictObject({ platform, development: pinned, postgres: pinned });
export type StarterImages = z.output<typeof starterImagesSchema>;

export function nativeStarterImages(selectedPlatform: string, input: unknown): StarterImages {
  const selected = platform.parse(selectedPlatform);
  if (!input)
    throw new Error(
      "Publish the native Starter work and PostgreSQL images, then configure KABIRO_STARTER_IMAGES with their platform and immutable digests",
    );
  const images = starterImagesSchema.parse(input);
  if (images.platform !== selected)
    throw new Error("Starter images do not match the selected native runtime platform");
  return images;
}

const WORK_BOOT_CMD =
  'if [ -f /opt/kabiro-starter-deps/package-lock.sha256 ] && [ "$(sha256sum package-lock.json | awk \'{print $1}\')" = "$(cat /opt/kabiro-starter-deps/package-lock.sha256)" ]; then [ -e node_modules ] || ln -s /opt/kabiro-starter-deps/node_modules node_modules; else [ -L node_modules ] && rm -f node_modules; npm ci --no-audit --no-fund; fi && npm run db:wait && npm run db:migrate';

const SKIP_DIRS = new Set(["node_modules", "dist", ".output", ".tanstack", ".git"]);
let basePromise: Promise<readonly { path: string; content: string }[]> | undefined;

async function loadBaseFiles() {
  basePromise ??= (async () => {
    const localRoot = resolve(import.meta.dir, "../../../../../templates/starter-app");
    const root = existsSync(localRoot) ? localRoot : resolve("templates/starter-app");
    const entries = await readdir(root, { recursive: true, withFileTypes: true });
    const files = (
      await Promise.all(
        entries.map(async (e) => {
          const rel = join(e.parentPath.slice(root.length + 1), e.name).replace(/\\/g, "/");
          const parts = rel.split("/");
          if (parts.some((p) => SKIP_DIRS.has(p)) || e.name.startsWith(".env")) return null;
          if (e.isSymbolicLink()) throw new Error("Starter contains a symlink");
          return e.isFile()
            ? { path: rel, content: await readFile(join(root, rel), "utf8") }
            : null;
        }),
      )
    ).filter((f): f is { path: string; content: string } => f !== null);
    if (!files.some((f) => f.path === ".kabiro/system.json"))
      throw new Error("Starter project requires .kabiro/system.json");
    return files;
  })().catch((cause) => {
    basePromise = undefined;
    throw cause;
  });
  return basePromise;
}

export async function starterFiles(input?: { platform?: string; images?: unknown }) {
  let images: StarterImages;
  if (input?.platform !== undefined) {
    images = nativeStarterImages(input.platform, input.images);
  } else {
    const [catalog, cfg] = [
      process.env["KABIRO_STARTER_IMAGES"],
      process.env["KABIRO_SUBSTRATE_WORKSPACES_CONFIGURATION"],
    ];
    if (!catalog || !cfg)
      throw new Error(
        "Starter creation requires published KABIRO_STARTER_IMAGES and the selected KABIRO_SUBSTRATE_WORKSPACES_CONFIGURATION",
      );
    const { runtime } = JSON.parse(await readFile(cfg, "utf8"));
    images = nativeStarterImages(
      `linux/${nativeRuntimeArchitecture(runtime)}`,
      JSON.parse(catalog),
    );
  }
  const runtime = {
    containers: [
      {
        name: "work",
        image: images.development,
        command: ["/bin/sh", "-ec", WORK_BOOT_CMD],
        volumeMounts: [{ name: "source", mountPath: "/workspace" }],
      },
      {
        name: "postgres",
        image: images.postgres,
        command: ["/usr/local/bin/docker-entrypoint.sh", "postgres", "-h", "127.0.0.1"],
        env: [
          { name: "POSTGRES_DB", value: "app" },
          { name: "POSTGRES_USER", value: "app" },
          { name: "PGDATA", value: "/data/pgdata" },
        ],
        volumeMounts: [{ name: "database", mountPath: "/data" }],
      },
    ],
    volumes: [
      { name: "source", durableDir: {} },
      { name: "database", durableDir: {} },
    ],
  };
  const files = (await loadBaseFiles()).map((f) => {
    if (f.path !== ".kabiro/system.json") return { ...f };
    const parsed = JSON.parse(f.content) as Record<string, unknown>;
    return { path: f.path, content: `${JSON.stringify({ ...parsed, runtime }, null, 2)}\n` };
  });
  if (files.length > 100 || files.reduce((n, f) => n + Buffer.byteLength(f.content), 0) > 2_000_000)
    throw new Error("Starter exceeds the supported source bounds");
  return files.sort((a, b) => a.path.localeCompare(b.path));
}
