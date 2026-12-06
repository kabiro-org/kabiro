import { z } from "zod";

export const deployTargetProvider = z.enum([
  "kubernetes",
  "aws",
  "azure",
  "cloudflare",
  "gcp",
  "hetzner",
]);
export type DeployTargetProvider = z.infer<typeof deployTargetProvider>;

export const PULUMI_PROVIDER_PACKAGES: Readonly<
  Record<DeployTargetProvider, { pkg: string; version: string; alias: string }>
> = {
  kubernetes: { pkg: "@pulumi/kubernetes", version: "^4.21.0", alias: "k8s" },
  aws: { pkg: "@pulumi/aws", version: "^6.70.0", alias: "aws" },
  azure: { pkg: "@pulumi/azure-native", version: "^2.89.0", alias: "azure" },
  cloudflare: { pkg: "@pulumi/cloudflare", version: "^5.49.0", alias: "cloudflare" },
  gcp: { pkg: "@pulumi/gcp", version: "^8.20.0", alias: "gcp" },
  hetzner: { pkg: "@pulumi/hcloud", version: "^1.23.0", alias: "hcloud" },
};

export type ProviderConfigFieldSpec = {
  key: string;
  label: string;
  placeholder: string;
  required?: boolean;
};

export const PROVIDER_CONFIG_FIELDS: Readonly<
  Record<DeployTargetProvider, readonly ProviderConfigFieldSpec[]>
> = {
  hetzner: [{ key: "region", label: "Location", placeholder: "fsn1" }],
  cloudflare: [],
  aws: [{ key: "region", label: "AWS Region", placeholder: "eu-central-1" }],
  gcp: [{ key: "region", label: "GCP Region", placeholder: "europe-west3" }],
  azure: [{ key: "region", label: "Azure Region", placeholder: "westeurope" }],
  kubernetes: [],
};

export const deployTargetEnvironment = z.enum(["development", "staging", "production"]);
export type DeployTargetEnvironment = z.infer<typeof deployTargetEnvironment>;

export const deployTargetAuthMode = z.enum(["oidc", "token"]);
export type DeployTargetAuthMode = z.infer<typeof deployTargetAuthMode>;

export function providerSupportsOidc(provider: DeployTargetProvider): boolean {
  return provider === "aws" || provider === "gcp" || provider === "azure";
}
