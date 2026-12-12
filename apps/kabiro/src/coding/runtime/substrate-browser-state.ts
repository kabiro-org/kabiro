import { z } from "zod";
import type { createDatabase } from "#db/client";
import { nativeRuntime, substrateConnection } from "#runtime-kubernetes/substrate-control";

export type BrowserDatabase = ReturnType<typeof createDatabase>;

export type BrowserExecutionScope = {
  id: string;
  turnID: string;
  changeID: string | null;
  attemptID: string;
  generation: number;
  agentSessionID: string;
  ownerID: string;
};

export type BrowserExecutionAuthority = (send: (expiresAt: string) => void) => Promise<void>;

export type BrowserAppSpec = {
  name: string;
  kind: "app";
  target: string;
  healthPath?: string | undefined;
};

export const browserInstallation = z.strictObject({
  image: z.string().regex(/^[a-zA-Z0-9.:/_-]+@sha256:[a-f0-9]{64}$/),
  routerURL: z.url().refine((value) => {
    const u = new URL(value);
    return (
      u.protocol === "wss:" &&
      u.pathname === "/" &&
      !u.username &&
      !u.password &&
      !u.search &&
      !u.hash
    );
  }),
  caFile: z.string().startsWith("/"),
  credentialFile: z.string().startsWith("/"),
});
export type BrowserInstallation = z.infer<typeof browserInstallation>;

export function configuredSubstrateBrowser() {
  return browserInstallation.parse({
    image: process.env["KABIRO_BROWSER_TOOLS_IMAGE"],
    routerURL: process.env["KABIRO_SUBSTRATE_ROUTER_URL"] ?? "wss://atenet-router.ate-system.svc",
    caFile:
      process.env["KABIRO_SUBSTRATE_ROUTER_CA_FILE"] ?? "/run/kabiro/substrate-control/ca.pem",
    credentialFile:
      process.env["KABIRO_SUBSTRATE_ROUTER_CREDENTIAL_FILE"] ??
      "/run/kabiro/substrate-control/credential-bundle.pem",
  });
}

export const parentInput = z.object({
  connection: substrateConnection,
  atespaceUID: z.uuid(),
  runtime: nativeRuntime,
  actorSelector: z.record(z.string(), z.string()),
});

export function sameBrowserScope(left: BrowserExecutionScope, right: BrowserExecutionScope) {
  return (
    ["id", "turnID", "changeID", "attemptID", "generation", "agentSessionID", "ownerID"] as const
  ).every((key) => left[key] === right[key]);
}
