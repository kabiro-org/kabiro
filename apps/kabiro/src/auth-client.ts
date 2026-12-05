import { oauthProviderClient } from "@better-auth/oauth-provider/client";
import { ssoClient } from "@better-auth/sso/client";
import { createAuthClient } from "better-auth/client";

export const kabiroIdentityClient = createAuthClient({
  plugins: [oauthProviderClient(), ssoClient()],
});
