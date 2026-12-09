import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { nativeRuntimeArchitecture } from "#runtime-kubernetes/substrate-profile";
import { parseSubstrateProjectTemplate } from "#runtime-kubernetes/substrate-project-template";
import type { renderSubstrateTemplate } from "../../apps/kabiro/src/coding/runtime/substrate-template";
import {
  type SubstrateInstallationConfiguration,
  substrateInstallationConfiguration,
} from "../../apps/kabiro/src/coding/runtime/substrate-workspaces";
import { nativeStarterImages } from "../../apps/kabiro/src/platform/setup/starter";
import pins from "../../deploy/substrate/pins.json";
import { requirePublishedRuntimeArtifacts } from "../../scripts/kabiro/artifacts";
import {
  requireNativeForgeOrigin,
  requireNativeRuntimeArtifact,
} from "../../scripts/kabiro/native-installation";
import template from "./native-project/actor-template.json";

const content = `${JSON.stringify(template, null, 2)}\n`;
export const nativeProjectTemplate = {
  path: ".kabiro/actor-template.json",
  content,
  sha256: createHash("sha256").update(content).digest("hex"),
};
export const nativeProjectDefinition = parseSubstrateProjectTemplate(content);
type Bootstrap = Parameters<typeof renderSubstrateTemplate>[2];

export function nativeProjectBootstrap(
  input: Omit<Partial<Bootstrap>, "assignment"> & {
    assignment?: Partial<Bootstrap["assignment"]>;
  } = {},
): Bootstrap {
  const assignment = {
    version: 1,
    runtimeAttemptId: "owned-native-attempt",
    generation: 1,
    controlUrl: "wss://kabiro.test/internal/runtime-connect",
    environmentVersion: 0,
    actorTemplatePath: nativeProjectTemplate.path,
    workspaceFolder: "/var/lib/kabiro/source/project",
    remoteWorkspaceFolder: "/var/lib/kabiro/source/project",
    repositoryUrl: "https://kabiro.test/source",
    repositoryIdentity: "owned-project",
    revision: "a".repeat(40),
    preserveWorkspace: true,
    channels: [{ name: "ide", kind: "ide", target: "", healthPath: "" }],
    processes: [],
  };
  return {
    source: { workspaceId: "owned-workspace", projectId: "owned-project" },
    parentToken: "owned-parent",
    childToken: "owned-child",
    kabiroCA: "-----BEGIN CERTIFICATE-----\nowned-public-ca\n-----END CERTIFICATE-----\n",
    entryTokens: { work: "owned-work-entry", database: "owned-database-entry" },
    ...input,
    assignment: { ...assignment, ...input.assignment },
  };
}

// Controlled tool/Forge inputs only. Native installation selection belongs to
// the explicit Substrate fixture; no legacy worker tuple is commissioned here.
export const ownedRuntimeConfiguration = {
  KABIRO_RUNTIME_HOST_IMAGE: `example.invalid/owned-runtime@sha256:${"a".repeat(64)}`,
  KABIRO_BROWSER_TOOLS_IMAGE: `example.invalid/owned-browser@sha256:${"d".repeat(64)}`,
  KABIRO_FORGEJO_API_URL: "http://127.0.0.1:1/api/v1",
  KABIRO_FORGEJO_TOKEN: "owned-mocked-forge-token",
  KABIRO_FORGEJO_OWNER: "owned-runtime-fixture",
};

/** Configuration data only. This fixture creates no native resources. */
export function nativeInstallationFixture(): SubstrateInstallationConfiguration {
  const connection: SubstrateInstallationConfiguration["connection"] = {
    bridge: "/usr/local/bin/kabiro-substrate-control",
    endpoint: "api.ate-system.svc:443",
    serverName: "api.ate-system.svc",
    caFile: "/run/kabiro/substrate-control/ca.pem",
    tokenFile: "/run/kabiro/substrate-control/token",
  };
  return {
    deployment: "fresh-workspaces",
    database: "kabiro",
    connection,
    provisioner: { ...connection, tokenFile: "/run/kabiro/substrate-provisioner/token" },
    editorPrincipal: "user:system:serviceaccount:kabiro:kabiro",
    connectorURL: "wss://kabiro.example/internal/runtime-connect",
    kabiroCAFile: "/run/kabiro/substrate-configuration/kabiro-ca.pem",
    workloadImage: `registry.example/kabiro-runtime@sha256:${"a".repeat(64)}`,
    resources: { cpuMilli: 2000, memoryMiB: 4096 },
    profile: pins.gvisor.version as SubstrateInstallationConfiguration["profile"],
    runtime: {
      sandboxClass: "gvisor",
      version: {
        schemaVersion: "v1",
        attributes: [
          { key: "architecture", value: "amd64" },
          { key: "sandbox_bundle_hash", value: `sha256:${"b".repeat(64)}` },
        ],
      },
    },
    workerSelector: {
      "kabiro.runtime/profile": pins.gvisor.version,
      "kabiro.dev/deployment": "native-proof",
    },
    egressHosts: ["git.example"],
  };
}

// A new owned control plane gets its own database attribution. This does not
// rewrite any retained installation, Actor binding or operator configuration.
function requireNativeLiveHost(
  host = { platform: process.platform as string, uid: process.getuid?.() },
) {
  if (host.platform !== "linux" || host.uid !== 1000)
    throw Error("Live Kabiro runtime proof requires a Linux control plane running as UID 1000");
}

export function nativeLiveConfiguration(
  value: unknown,
  database: string,
  forge: Record<string, string | undefined>,
  host = { platform: process.platform as string, uid: process.getuid?.() },
) {
  requireNativeLiveHost(host);
  if (!/^owned_[a-f0-9]{32}$/.test(database))
    throw Error("Live Kabiro runtime proof requires its exactly owned database");
  const configuration = substrateInstallationConfiguration(value);
  if (configuration.deployment !== "fresh-workspaces")
    throw Error("Live Kabiro proof must use the normal fresh-workspaces Substrate path");
  nativeRuntimeArchitecture(configuration.runtime);
  if (configuration.connection.tokenFile === configuration.provisioner.tokenFile)
    throw Error("Live Kabiro proof requires separate native Owner and Editor credentials");
  requireNativeForgeOrigin(forge, configuration);
  return { ...configuration, database };
}

export async function nativeLiveArtifacts(
  configuration: ReturnType<typeof nativeLiveConfiguration>,
  runtimeHostImage: string,
  directory = ".kabiro",
) {
  const artifacts = await requirePublishedRuntimeArtifacts(directory);
  requireNativeRuntimeArtifact(configuration, artifacts);
  if (runtimeHostImage !== artifacts["runtime-host"])
    throw Error("Live Kabiro tools differ from the selected artifact generation");
  return artifacts;
}

export async function saveNativeLiveConfiguration(file: string, value: unknown, retained: boolean) {
  const text = `${JSON.stringify(value)}\n`;
  if (retained) {
    if ((await readFile(file, "utf8")) !== text)
      throw Error("Retained native fixture configuration differs; recreate the owned fixture");
    return file;
  }
  await writeFile(file, text, { flag: "wx", mode: 0o600 });
  return file;
}

// Exact authored source only; never recursively copy a checkout, generated output
// or credentials into a live fixture. The catalog is explicit, never a fake default.
async function runtimeProjectFiles(input: { platform: string; images: unknown }) {
  const images = nativeStarterImages(input.platform, input.images);
  const paths = [
    ".kabiro/actor-template.json",
    ".kabiro/system.json",
    ".forgejo/workflows/kabiro-verification.yml",
    "package.json",
    "README.md",
    "src/server.mjs",
    "src/version.txt",
    "src/worker.mjs",
    "support.mjs",
  ];
  return Promise.all(
    paths.map(async (path) => {
      let content = await readFile(resolve(import.meta.dir, "runtime-project", path), "utf8");
      if (path === ".kabiro/actor-template.json") {
        const parsed = parseSubstrateProjectTemplate(content);
        const work = parsed.containers.find((container) => container.name === "work");
        if (!work) throw new Error("Native runtime fixture has no work container");
        work.image = images.development;
        content = `${JSON.stringify(parsed, null, 2)}\n`;
      }
      return { path, content };
    }),
  );
}

// Live consumers select the actual native worker, then read the installation's
// explicit catalog. Missing publication fails before their owned setup begins.
export async function configuredRuntimeProjectFiles(nativeConfiguration: string) {
  const { runtime } = JSON.parse(await readFile(nativeConfiguration, "utf8"));
  const platform = `linux/${nativeRuntimeArchitecture(runtime)}`;
  const raw = process.env["KABIRO_STARTER_IMAGES"];
  const images: unknown = raw ? JSON.parse(raw) : undefined;
  return runtimeProjectFiles({ platform, images });
}
