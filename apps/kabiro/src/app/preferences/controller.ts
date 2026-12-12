import { eq } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { accountAccess } from "#db/schema";
import {
  defaultDesktopBackgroundKey,
  type DesktopBackgroundKey,
  isDesktopBackgroundKey,
} from "#domain/interface";

export type UIPreference = {
  desktopBackgroundKey: DesktopBackgroundKey;
};

export function createUIPreferenceController(database: ReturnType<typeof createDatabase>) {
  return {
    async get(userID: string): Promise<UIPreference> {
      const rows = await database.db
        .select({ desktopBackgroundKey: accountAccess.desktopBackgroundKey })
        .from(accountAccess)
        .where(eq(accountAccess.userId, userID))
        .limit(1);
      const key = rows[0]?.desktopBackgroundKey;
      return {
        desktopBackgroundKey: isDesktopBackgroundKey(key) ? key : defaultDesktopBackgroundKey,
      };
    },
    async set(userID: string, desktopBackgroundKey: DesktopBackgroundKey): Promise<UIPreference> {
      const now = new Date();
      await database.db
        .insert(accountAccess)
        .values({
          userId: userID,
          desktopBackgroundKey,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: accountAccess.userId,
          set: {
            desktopBackgroundKey,
            updatedAt: now,
          },
        });
      return { desktopBackgroundKey };
    },
  };
}
