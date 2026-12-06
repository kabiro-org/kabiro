import { createForgejoClient } from "#forge/forge";

export function envForgejoClient(): ReturnType<typeof createForgejoClient> {
  const apiURL = process.env["KABIRO_FORGEJO_API_URL"];
  const token = process.env["KABIRO_FORGEJO_TOKEN"];
  if (!apiURL || !token) {
    throw new Error("Test Forgejo configuration is required");
  }
  return createForgejoClient({ apiURL, token });
}
