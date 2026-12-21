import { ssoClient } from "@better-auth/sso/client";
import { createAuthClient } from "better-auth/client";

const makeAuthClient = () =>
  createAuthClient({
    plugins: [ssoClient()],
  });

let cachedClient: ReturnType<typeof makeAuthClient> | undefined;

export function kabiroIdentityClient() {
  cachedClient ??= makeAuthClient();
  return cachedClient;
}
