import { ssoClient } from "@better-auth/sso/client";
import { createClientOnlyFn } from "@tanstack/solid-start";
import { createAuthClient } from "better-auth/client";

const makeAuthClient = () =>
  createAuthClient({
    plugins: [ssoClient()],
  });

let cachedClient: ReturnType<typeof makeAuthClient> | undefined;

export const kabiroIdentityClient = createClientOnlyFn(() => {
  cachedClient ??= makeAuthClient();
  return cachedClient;
});
