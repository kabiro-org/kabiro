import { and, desc, eq, isNull, or } from "drizzle-orm";
import { type createDatabase, isUniqueViolation } from "#db/client";
import { authUser, userSSHKey } from "#db/schema";
import {
  computeOpenSSHFingerprint,
  parseOpenSSHPublicKey,
  type UserSSHKeyView,
} from "#domain/workspace";
import { CommandError } from "../../shared/command-error";

const MAX_SSH_KEYS_PER_USER = 25;

export function createUserSSHKeys(
  database: ReturnType<typeof createDatabase>,
  options?: { onKeyRemoved?: (keyID: string) => void },
) {
  const { db } = database;
  return {
    async list(userID: string): Promise<UserSSHKeyView[]> {
      const rows = await db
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
      return rows.map((r) => ({
        ...r,
        createdAt: r.createdAt.toISOString(),
        lastUsedAt: r.lastUsedAt?.toISOString() ?? null,
      }));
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
      const title = (input.title?.trim() || parsed.comment || parsed.keyType).slice(0, 80);
      const existing = await db
        .select({ userId: userSSHKey.userId, fingerprint: userSSHKey.fingerprint })
        .from(userSSHKey)
        .where(or(eq(userSSHKey.userId, userID), eq(userSSHKey.fingerprint, fingerprint)));
      const own = existing.filter((i) => i.userId === userID);
      if (own.some((i) => i.fingerprint === fingerprint))
        throw new CommandError("conflict", "This SSH public key is already added to your account.");
      if (own.length >= MAX_SSH_KEYS_PER_USER)
        throw new CommandError(
          "invalid",
          `You can store up to ${MAX_SSH_KEYS_PER_USER} SSH keys. Remove an unused key first.`,
        );
      if (existing.some((i) => i.fingerprint === fingerprint))
        throw new CommandError(
          "conflict",
          "This SSH public key is already registered on another account.",
        );
      const [id, now] = [crypto.randomUUID(), new Date()];
      try {
        await db.insert(userSSHKey).values({
          id,
          userId: userID,
          title,
          keyType: parsed.keyType,
          fingerprint,
          lastUsedAt: null,
          createdAt: now,
        });
      } catch (cause) {
        if (isUniqueViolation(cause))
          throw new CommandError("conflict", "This SSH public key is already registered.");
        throw cause;
      }
      return {
        id,
        title,
        keyType: parsed.keyType,
        fingerprint,
        createdAt: now.toISOString(),
        lastUsedAt: null,
      };
    },
    async remove(userID: string, keyID: string): Promise<{ removed: boolean }> {
      const deleted = await db
        .delete(userSSHKey)
        .where(and(eq(userSSHKey.id, keyID), eq(userSSHKey.userId, userID)))
        .returning({ id: userSSHKey.id });
      if (!deleted.length) throw new CommandError("not-found", "SSH key not found.");
      for (const key of deleted) options?.onKeyRemoved?.(key.id);
      return { removed: true };
    },
    async resolveUserByFingerprint(
      fingerprint: string,
    ): Promise<{ userID: string; keyID: string } | null> {
      const trimmed = fingerprint.trim();
      if (!trimmed.startsWith("SHA256:")) return null;
      const [row] = await db
        .select({ id: userSSHKey.id, userId: userSSHKey.userId })
        .from(userSSHKey)
        .innerJoin(authUser, eq(authUser.id, userSSHKey.userId))
        .where(and(eq(userSSHKey.fingerprint, trimmed), isNull(authUser.disabledAt)))
        .limit(1);
      if (!row) return null;
      void db
        .update(userSSHKey)
        .set({ lastUsedAt: new Date() })
        .where(eq(userSSHKey.id, row.id))
        .catch(() => {});
      return { userID: row.userId, keyID: row.id };
    },
  };
}
