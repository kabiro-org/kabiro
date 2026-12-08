import type { SubstrateInstallationConfiguration } from "../../apps/kabiro/src/coding/runtime/substrate-workspaces";
import pins from "../../deploy/substrate/pins.json";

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
