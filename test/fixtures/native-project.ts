import { createHash } from "node:crypto";
import { parseSubstrateProjectTemplate } from "#runtime-kubernetes/substrate-project-template";
import type { SubstrateInstallationConfiguration } from "../../apps/kabiro/src/coding/runtime/substrate-config";
import type { renderSubstrateTemplate } from "../../apps/kabiro/src/coding/runtime/substrate-template";
import template from "./native-project/actor-template.json";

const content = `${JSON.stringify(template, null, 2)}\n`;
export const nativeProjectTemplate = {
  path: ".kabiro/actor-template.json",
  content,
  sha256: createHash("sha256").update(content).digest("hex"),
};
export const nativeProjectDefinition = parseSubstrateProjectTemplate(content);
type Bootstrap = Parameters<typeof renderSubstrateTemplate>[2];

export const nativeProjectBootstrap = (input: Partial<Bootstrap> = {}): Bootstrap => ({
  version: 2,
  projectId: "owned-project",
  controlUrl: "wss://kabiro.test/internal/runtime-connect",
  bootstrapToken: "owned-parent-bootstrap-v2",
  kabiroCA: "-----BEGIN CERTIFICATE-----\nowned-public-ca\n-----END CERTIFICATE-----\n",
  entryTokens: { work: "owned-work-entry-v2", database: "owned-database-entry-v2" },
  ...input,
});

export const ownedRuntimeConfiguration = {
  KABIRO_BROWSER_TOOLS_IMAGE: `example.invalid/owned-browser@sha256:${"d".repeat(64)}`,
  KABIRO_FORGEJO_API_URL: "http://127.0.0.1:1/api/v1",
  KABIRO_FORGEJO_TOKEN: "owned-mocked-forge-token",
  KABIRO_FORGEJO_OWNER: "owned-runtime-fixture",
};

export function nativeInstallationFixture(): SubstrateInstallationConfiguration {
  const connection = {
    bridge: "/usr/local/bin/kabiro-substrate-control",
    endpoint: "api.ate-system.svc:443",
    caFile: "/run/kabiro/substrate-control/ca.pem",
    tokenFile: "/run/kabiro/substrate-control/token",
  };
  return {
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
