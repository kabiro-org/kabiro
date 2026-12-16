import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";
import { nativeRuntimeArchitecture } from "#runtime-kubernetes/substrate-profile";
import { parseSubstrateProjectTemplate } from "#runtime-kubernetes/substrate-project-template";

const platform = z.enum(["linux/amd64", "linux/arm64"]);
const pinned = z.string().regex(/^[a-zA-Z0-9._:/-]+@sha256:[a-f0-9]{64}$/);
const starterImagesSchema = z.strictObject({
  platform,
  development: pinned,
  postgres: pinned,
});
export type StarterImages = z.output<typeof starterImagesSchema>;

// These are published, prepared images, not upstream root images or Dockerfiles.
// The caller selects the native worker platform, never the control-plane host.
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

async function configuredStarterImages() {
  const catalog = process.env["KABIRO_STARTER_IMAGES"];
  const configuration = process.env["KABIRO_SUBSTRATE_WORKSPACES_CONFIGURATION"];
  if (!catalog || !configuration)
    throw new Error(
      "Starter creation requires published KABIRO_STARTER_IMAGES and the selected KABIRO_SUBSTRATE_WORKSPACES_CONFIGURATION",
    );
  const { runtime } = JSON.parse(await readFile(configuration, "utf8"));
  return nativeStarterImages(`linux/${nativeRuntimeArchitecture(runtime)}`, JSON.parse(catalog));
}

function actorTemplate(images: StarterImages) {
  return `${JSON.stringify(
    parseSubstrateProjectTemplate(
      JSON.stringify({
        containers: [
          {
            name: "work",
            image: images.development,
            command: [
              "/bin/sh",
              "-ec",
              'if [ -f /opt/kabiro-starter-deps/package-lock.sha256 ] && [ "$(sha256sum package-lock.json | awk \'{print $1}\')" = "$(cat /opt/kabiro-starter-deps/package-lock.sha256)" ]; then [ -e node_modules ] || ln -s /opt/kabiro-starter-deps/node_modules node_modules; else [ -L node_modules ] && rm -f node_modules; npm ci --no-audit --no-fund; fi && npm run db:wait && npm run db:migrate',
            ],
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
      }),
    ),
    null,
    2,
  )}\n`;
}

type StarterFile = { path: string; content: string };

let baseTemplatePromise: Promise<readonly StarterFile[]> | undefined;
const starterFilesCache = new Map<string, readonly StarterFile[]>();

async function loadBaseTemplateFiles(): Promise<readonly StarterFile[]> {
  if (!baseTemplatePromise) {
    baseTemplatePromise = (async () => {
      const root = resolve(import.meta.dir, "../../../../../templates/starter-app");
      const files: StarterFile[] = [];
      async function walk(directory: string, prefix = "") {
        const entries = await readdir(directory, { withFileTypes: true });
        await Promise.all(
          entries.map(async (entry) => {
            if (
              ["node_modules", "dist", ".output", ".tanstack", ".git"].includes(entry.name) ||
              entry.name.startsWith(".env")
            )
              return;
            if (entry.isSymbolicLink()) throw new Error("Starter contains a symlink");
            const path = prefix + entry.name;
            if (entry.isDirectory()) await walk(resolve(directory, entry.name), `${path}/`);
            else if (entry.isFile())
              files.push({ path, content: await readFile(resolve(directory, entry.name), "utf8") });
          }),
        );
      }
      await walk(root);
      files.sort((left, right) => left.path.localeCompare(right.path));
      if (files.some((file) => file.path === ".kabiro/actor-template.json"))
        throw new Error("Starter ActorTemplate must use the selected published image catalog");
      return files;
    })().catch((cause) => {
      baseTemplatePromise = undefined;
      throw cause;
    });
  }
  return baseTemplatePromise;
}

// Only the authored template. Installed packages, generated output and local
// secrets can never become Project source through Starter creation.
export async function starterFiles(input?: { platform?: string; images?: unknown }) {
  const images =
    input?.platform !== undefined
      ? nativeStarterImages(input.platform, input.images)
      : await configuredStarterImages();
  const cacheKey = JSON.stringify(images);
  const cached = starterFilesCache.get(cacheKey);
  if (cached) return cached.map((file) => ({ ...file }));
  const base = await loadBaseTemplateFiles();
  const files = [...base, { path: ".kabiro/actor-template.json", content: actorTemplate(images) }];
  if (
    files.length > 100 ||
    files.reduce((size, file) => size + Buffer.byteLength(file.content), 0) > 2_000_000
  )
    throw new Error("Starter exceeds the supported source bounds");
  files.sort((left, right) => left.path.localeCompare(right.path));
  starterFilesCache.set(cacheKey, files);
  return files.map((file) => ({ ...file }));
}
