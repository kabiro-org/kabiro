import { and, eq, sql as expression, or } from "drizzle-orm";
import { z } from "zod";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { installationSetting } from "#db/schema";
import { reportFailure } from "../server/failure-log";
import { json, readBoundedJSON } from "../server/http";
import { createAccessController } from "./controller";
import type { createIdentityConfiguration } from "./identity-configuration";

const FORGE_CONNECTION_KEY = "forge_connection";

export function createForgeIdentityRoutes(options: {
  database: ReturnType<typeof createDatabase>;
  identity: Pick<ReturnType<typeof createIdentityConfiguration>, "ensureForgeClient"> & {
    requireFresh: (request: Request) => Promise<unknown>;
  };
  forgeOrigin: string;
  discoveryURL: string;
  reconcile: () => Promise<void>;
}) {
  const access = createAccessController(options.database);
  return async (request: Request, userID: string): Promise<Response | undefined> => {
    const path = new URL(request.url).pathname;
    if (!["/api/admin/forge/client", "/api/admin/forge/connection"].includes(path))
      return undefined;
    if (request.method !== "POST") return new Response(null, { status: 405 });
    await access.requireSystemManager(userID);
    await options.identity.requireFresh(request);
    if (path.endsWith("/client")) {
      const parsed = await readBoundedJSON(request, { maxBytes: 16 * 1024, timeoutMs: 10_000 });
      if (!parsed.ok) return json({ error: parsed.error }, parsed.status);
      const input = z
        .object({ redirectURI: z.url(), discoveryURL: z.url() })
        .strict()
        .parse(parsed.value);
      const callback = new URL(input.redirectURI);
      if (
        callback.origin !== options.forgeOrigin ||
        callback.pathname !== "/user/oauth2/Kabiro/callback" ||
        callback.username ||
        callback.password ||
        callback.search ||
        callback.hash
      )
        return json({ error: "Forge callback differs from this installation" }, 400);
      if (input.discoveryURL !== options.discoveryURL)
        return json({ error: "Forge discovery differs from this installation" }, 400);
      // Record the native source identity before creating its OAuth client.
      const db = drizzleTransaction(options.database.client);
      await db
        .insert(installationSetting)
        .values({
          key: FORGE_CONNECTION_KEY,
          state: "create-intended",
          updatedBy: userID,
          payload: {
            sourceName: "Kabiro",
            discoveryUrl: input.discoveryURL,
            redirectUri: input.redirectURI,
            sourceId: null,
            intendedBy: userID,
            observedAt: null,
          },
        })
        .onConflictDoNothing({ target: installationSetting.key });
      const [intent] = await db
        .select({
          discoveryURL: expression<string>`${installationSetting.payload}->>'discoveryUrl'`,
          redirectURI: expression<string>`${installationSetting.payload}->>'redirectUri'`,
        })
        .from(installationSetting)
        .where(eq(installationSetting.key, FORGE_CONNECTION_KEY));
      if (
        !intent ||
        intent.discoveryURL !== input.discoveryURL ||
        intent.redirectURI !== input.redirectURI
      )
        return json({ error: "Forge connection identity differs from its intent" }, 409);
      const clientID = await options.identity.ensureForgeClient(request.headers, input.redirectURI);
      return json({ clientID });
    }
    const parsed = await readBoundedJSON(request, { maxBytes: 16 * 1024, timeoutMs: 10_000 });
    if (!parsed.ok) return json({ error: parsed.error }, parsed.status);
    const { sourceID } = z
      .object({ sourceID: z.number().int().positive() })
      .strict()
      .parse(parsed.value);
    const db = drizzleTransaction(options.database.client);
    const observedAt = new Date().toISOString();
    const [intent] = await db
      .update(installationSetting)
      .set({
        state: "ready",
        payload: expression`${installationSetting.payload} || ${JSON.stringify({
          sourceId: sourceID,
          observedAt,
        })}::jsonb`,
        updatedBy: userID,
        updatedAt: expression`now()`,
      })
      .where(
        and(
          eq(installationSetting.key, FORGE_CONNECTION_KEY),
          or(
            expression`(${installationSetting.payload}->>'sourceId') IS NULL`,
            expression`(${installationSetting.payload}->>'sourceId') = ${String(sourceID)}`,
          ),
        ),
      )
      .returning({ key: installationSetting.key });
    if (!intent) return json({ error: "Forge source differs from its intended identity" }, 409);
    await options.database.client`
      INSERT INTO kabiro.operation(
        id, kind, scope_type, scope_id, idempotency_key, active_key, state, payload, updated_at
      )
      SELECT
        gen_random_uuid(),
        'access.revocation',
        'user',
        user_id::text,
        'access.revocation:' || user_id::text,
        NULL,
        'pending',
        jsonb_build_object('userId', user_id::text, 'version', 1, 'processedVersion', 0),
        now()
      FROM kabiro.account_access
      ON CONFLICT (idempotency_key) DO UPDATE SET
        state = 'pending',
        payload = jsonb_set(
          kabiro.operation.payload,
          '{version}',
          to_jsonb(((kabiro.operation.payload->>'version')::bigint + 1))
        ),
        completed_at = NULL,
        updated_at = now()`;
    // Native connection readiness is separate from retained per-account reconciliation.
    // Failed accounts remain prohibited and the durable worker retries their intent.
    await options.reconcile().catch(reportFailure("Forge access reconciliation remains pending"));
    return new Response(null, { status: 204 });
  };
}
