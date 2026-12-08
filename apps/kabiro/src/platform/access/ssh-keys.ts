import { and, desc, eq } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { authUser, userSSHKey } from "#db/schema";
import {
  computeOpenSSHFingerprint,
  parseOpenSSHPublicKey,
  type UserSSHKeyView,
} from "#domain/workspace/ssh";
import { CommandError } from "../../shared/command-error";

const MAX_SSH_KEYS_PER_USER = 25;

export type { UserSSHKeyView };

function toView(row: {
  id: string;
  title: string;
  keyType: string;
  fingerprint: string;
  createdAt: Date;
  lastUsedAt: Date | null;
}): UserSSHKeyView {
  return {
    id: row.id,
    title: row.title,
    keyType: row.keyType,
    fingerprint: row.fingerprint,
    createdAt: row.createdAt.toISOString(),
    lastUsedAt: row.lastUsedAt ? row.lastUsedAt.toISOString() : null,
  };
}

export function createUserSSHKeys(database: ReturnType<typeof createDatabase>) {
  return {
    async list(userID: string): Promise<UserSSHKeyView[]> {
      const rows = await database.db
        .select({
          id: userSSHKey.id,
          title: userSSHKey.title,
          keyType: userSSHKey.keyType,
          fingerprint: userSSHKey.fingerprint,
          createdAt: userSSHKey.createdAt,
          lastUsedAt: userSSHKey.lastUsedAt,
        })
        .from(userSSHKey)
        .where(eq(userSSHKey.userId, userID))
        .orderBy(desc(userSSHKey.createdAt));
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
        .select({ id: userSSHKey.id })
        .from(userSSHKey)
        .where(eq(userSSHKey.fingerprint, fingerprint))
        .limit(1);
      if (keyWithSameFingerprint.length > 0) {
        throw new CommandError(
          "conflict",
          "This SSH public key is already registered on another account.",
        );
      }

      const id = crypto.randomUUID();
      const now = new Date();
      await database.db.insert(userSSHKey).values({
        id,
        userId: userID,
        title: rawTitle,
        keyType: parsed.keyType,
        publicKey: parsed.normalizedPublicKey,
        fingerprint,
        lastUsedAt: null,
        createdAt: now,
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
        .delete(userSSHKey)
        .where(and(eq(userSSHKey.id, keyID), eq(userSSHKey.userId, userID)))
        .returning({ id: userSSHKey.id });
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
      const rows = await database.db
        .select({
          id: userSSHKey.id,
          userId: userSSHKey.userId,
        })
        .from(userSSHKey)
        .innerJoin(authUser, eq(authUser.id, userSSHKey.userId))
        .where(eq(userSSHKey.fingerprint, trimmed))
        .limit(1);
      const row = rows[0];
      if (!row) return null;

      // Best-effort lastUsedAt update; never block SSH login on telemetry write.
      const now = new Date();
      void database.db
        .update(userSSHKey)
        .set({
          lastUsedAt: now,
        })
        .where(eq(userSSHKey.id, row.id))
        .catch(() => {});

      return { userID: row.userId, keyID: row.id };
    },
  };
}
