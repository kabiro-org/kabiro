import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { nativeRuntimeArchitecture } from "#runtime-kubernetes/substrate-profile";
import { parseSubstrateProjectTemplate } from "#runtime-kubernetes/substrate-project-template";
import type { renderSubstrateTemplate } from "../../apps/kabiro/src/coding/runtime/substrate-template";
import type { SubstrateInstallationConfiguration } from "../../apps/kabiro/src/coding/runtime/substrate-workspaces";
import { nativeStarterImages } from "../../apps/kabiro/src/platform/setup/starter";
import template from "./native-project/actor-template.json";

const content = `${JSON.stringify(template, null, 2)}\n`;
export const nativeProjectTemplate = {
  path: ".kabiro/actor-template.json",
  content,
  sha256: createHash("sha256").update(content).digest("hex"),
};
export const nativeProjectDefinition = parseSubstrateProjectTemplate(content);
type Bootstrap = Parameters<typeof renderSubstrateTemplate>[2];

export function nativeProjectBootstrap(input: Partial<Bootstrap> = {}): Bootstrap {
  return {
    version: 2,
    projectId: "owned-project",
    controlUrl: "wss://kabiro.test/internal/runtime-connect",
    bootstrapToken: "owned-parent-bootstrap-v2",
    kabiroCA: "-----BEGIN CERTIFICATE-----\nowned-public-ca\n-----END CERTIFICATE-----\n",
    entryTokens: { work: "owned-work-entry-v2", database: "owned-database-entry-v2" },
    ...input,
  };
}

// Controlled tool/Forge inputs only. Native installation selection belongs to
// the explicit Substrate fixture; no legacy worker tuple is commissioned here.
export const ownedRuntimeConfiguration = {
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
    profile: "microvm-default",
    runtime: {
      sandboxClass: "microvm",
      version: {
        schemaVersion: "v1",
        attributes: [
          { key: "architecture", value: "amd64" },
          { key: "sandbox_bundle_hash", value: `sha256:${"b".repeat(64)}` },
        ],
      },
    },
    workerSelector: {
      "kabiro.runtime/profile": "microvm-default",
      "kabiro.dev/deployment": "native-proof",
    },
    egressHosts: ["git.example"],
  };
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
