import { readFileSync } from "node:fs";
import { substrateRepositoryCloneURL } from "#domain/runtime";
import { nativeRuntimeArchitecture } from "../../apps/kabiro/src/coding/runtime/substrate-control";
import {
  applyActorEdgeConfiguration,
  substrateInstallationConfiguration,
} from "../../apps/kabiro/src/coding/runtime/substrate-config";
import { nativeStarterImages } from "../../apps/kabiro/src/platform/setup/starter";
import type { RuntimeArtifacts } from "./artifacts";

type Env = Record<string, string | undefined>;
type Cfg = ReturnType<typeof requireNativeInstallation>;

export function requireNativeInstallation(
  env: Env = process.env,
  expected?: { editorPrincipal?: string; workloadImage?: string },
) {
  const file = env["KABIRO_SUBSTRATE_WORKSPACES_CONFIGURATION"];
  if (!file) throw new Error("Kabiro startup requires KABIRO_SUBSTRATE_WORKSPACES_CONFIGURATION");
  const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  const defaults = {
    ...(expected?.workloadImage ? { workloadImage: expected.workloadImage } : {}),
    ...(expected?.editorPrincipal ? { editorPrincipal: expected.editorPrincipal } : {}),
  };
  const cfg = substrateInstallationConfiguration(
    applyActorEdgeConfiguration({ ...defaults, ...raw }, env),
  );
  nativeRuntimeArchitecture(cfg.runtime);
  if (expected?.editorPrincipal && cfg.editorPrincipal !== expected.editorPrincipal)
    throw new Error("Substrate Editor identity differs from this Kabiro ServiceAccount");
  return cfg;
}

export function requireNativeForgeOrigin(env: Env, cfg: Cfg) {
  const origin = env["KABIRO_FORGEJO_PUBLIC_URL"];
  if (!origin) throw new Error("Native installation requires the Forge HTTPS origin");
  return new URL(
    substrateRepositoryCloneURL(new URL("/kabiro/bootstrap.git", origin).href, cfg, env),
  ).origin;
}

export function requireNativeRuntimeArtifact(cfg: Cfg, artifacts: RuntimeArtifacts) {
  if (cfg.workloadImage !== artifacts["runtime-host"])
    throw new Error(
      "Substrate workloadImage differs from the exact Actor image in this Kabiro artifact generation",
    );
}

export function requireNativeStarterImages(env: Env = process.env) {
  const cfg = requireNativeInstallation(env);
  try {
    const catalog = env["KABIRO_STARTER_IMAGES"]
      ? JSON.parse(env["KABIRO_STARTER_IMAGES"])
      : undefined;
    return nativeStarterImages(`linux/${nativeRuntimeArchitecture(cfg.runtime)}`, catalog);
  } catch (e) {
    if (e instanceof SyntaxError)
      throw new Error("KABIRO_STARTER_IMAGES must contain the published native image catalog");
    throw e;
  }
}
