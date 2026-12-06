import { and, desc, eq, sql as query } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { authUser, operation } from "#db/schema";
import {
  computeOpenSSHFingerprint,
  parseOpenSSHPublicKey,
  type UserSSHKeyView,
} from "#domain/workspace/ssh";
import { CommandError } from "../command-error";

export const USER_SSH_KEY_KIND = "user.ssh_key";
const MAX_SSH_KEYS_PER_USER = 25;

export type { UserSSHKeyView };

function toView(row: {
  id: string;
  createdAt: Date;
  payload: Record<string, unknown>;
}): UserSSHKeyView {
  return {
    id: row.id,
    title: typeof row.payload["title"] === "string" ? row.payload["title"] : "SSH key",
    keyType: typeof row.payload["keyType"] === "string" ? row.payload["keyType"] : "unknown",
    fingerprint: typeof row.payload["fingerprint"] === "string" ? row.payload["fingerprint"] : "",
    createdAt: row.createdAt.toISOString(),
    lastUsedAt: typeof row.payload["lastUsedAt"] === "string" ? row.payload["lastUsedAt"] : null,
  };
}

export function createUserSSHKeys(database: ReturnType<typeof createDatabase>) {
  return {
    async list(userID: string): Promise<UserSSHKeyView[]> {
      const rows = await database.db
        .select({
          id: operation.id,
          createdAt: operation.createdAt,
          payload: operation.payload,
        })
        .from(operation)
        .where(
          and(
            eq(operation.kind, USER_SSH_KEY_KIND),
            eq(operation.scopeType, "user"),
            eq(operation.scopeId, userID),
            eq(operation.state, "active"),
          ),
        )
        .orderBy(desc(operation.createdAt));
      return rows.map(toView);
    },

    async add(
      userID: string,
      input: { title?: string | undefined; publicKey: string },
    ): Promise<UserSSHKeyView> {
      let parsed: ReturnType<typeof parseOpenSSHPublicKey>;
      try {
        parsed = parseOpenSSHPublicKey(input.publicKey);
      } catch (cause) {
        throw new CommandError(
          "invalid",
          cause instanceof Error ? cause.message : "Invalid OpenSSH public key",
        );
      }
      const fingerprint = await computeOpenSSHFingerprint(parsed.wireBytes);
      const rawTitle = (input.title?.trim() || parsed.comment || parsed.keyType).slice(0, 80);
      const idempotencyKey = `${USER_SSH_KEY_KIND}:${fingerprint}`;

      const existing = await this.list(userID);
      if (existing.some((item) => item.fingerprint === fingerprint)) {
        throw new CommandError("conflict", "This SSH public key is already added to your account.");
      }
      if (existing.length >= MAX_SSH_KEYS_PER_USER) {
        throw new CommandError(
          "invalid",
          `You can store up to ${MAX_SSH_KEYS_PER_USER} SSH keys. Remove an unused key first.`,
        );
      }

      const keyWithSameFingerprint = await database.db
        .select({ id: operation.id })
        .from(operation)
        .where(
          and(eq(operation.kind, USER_SSH_KEY_KIND), eq(operation.idempotencyKey, idempotencyKey)),
        )
        .limit(1);
      if (keyWithSameFingerprint.length > 0) {
        throw new CommandError(
          "conflict",
          "This SSH public key is already registered on another account.",
        );
      }

      const id = crypto.randomUUID();
      const now = new Date();
      const payload = {
        title: rawTitle,
        keyType: parsed.keyType,
        publicKey: parsed.normalizedPublicKey,
        fingerprint,
        lastUsedAt: null,
      };
      await database.db.insert(operation).values({
        id,
        kind: USER_SSH_KEY_KIND,
        scopeType: "user",
        scopeId: userID,
        idempotencyKey,
        state: "active",
        payload,
        createdBy: userID,
        createdAt: now,
        updatedAt: now,
      });

      return {
        id,
        title: rawTitle,
        keyType: parsed.keyType,
        fingerprint,
        createdAt: now.toISOString(),
        lastUsedAt: null,
      };
    },

    async remove(userID: string, keyID: string): Promise<{ removed: boolean }> {
      const deleted = await database.db
        .delete(operation)
        .where(
          and(
            eq(operation.id, keyID),
            eq(operation.kind, USER_SSH_KEY_KIND),
            eq(operation.scopeType, "user"),
            eq(operation.scopeId, userID),
          ),
        )
        .returning({ id: operation.id });
      if (deleted.length === 0) {
        throw new CommandError("not-found", "SSH key not found.");
      }
      return { removed: true };
    },

    async resolveUserByFingerprint(
      fingerprint: string,
    ): Promise<{ userID: string; keyID: string } | null> {
      const trimmed = fingerprint.trim();
      if (!trimmed.startsWith("SHA256:")) return null;
      const idempotencyKey = `${USER_SSH_KEY_KIND}:${trimmed}`;
      const rows = await database.db
        .select({
          id: operation.id,
          scopeId: operation.scopeId,
          payload: operation.payload,
        })
        .from(operation)
        .innerJoin(authUser, eq(query`${authUser.id}::text`, operation.scopeId))
        .where(
          and(
            eq(operation.kind, USER_SSH_KEY_KIND),
            eq(operation.idempotencyKey, idempotencyKey),
            eq(operation.state, "active"),
          ),
        )
        .limit(1);
      const row = rows[0];
      if (!row) return null;

      // Best-effort lastUsedAt update; never block SSH login on telemetry write.
      const now = new Date();
      void database.db
        .update(operation)
        .set({
          payload: { ...row.payload, lastUsedAt: now.toISOString() },
          updatedAt: now,
        })
        .where(eq(operation.id, row.id))
        .catch(() => {});

      return { userID: row.scopeId, keyID: row.id };
    },
  };
}
