import { and, desc, eq, isNotNull } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { userDesktopState } from "#db/schema";
import {
  type DesktopBackgroundKey,
  defaultDesktopBackgroundKey,
  isDesktopBackgroundKey,
} from "#domain/interface/background";

export type UIPreference = {
  desktopBackgroundKey: DesktopBackgroundKey;
};

export function createUIPreferenceController(database: ReturnType<typeof createDatabase>) {
  return {
    async get(userID: string): Promise<UIPreference> {
      const rows = await database.db
        .select({ desktopBackgroundKey: userDesktopState.desktopBackgroundKey })
        .from(userDesktopState)
        .where(
          and(
            eq(userDesktopState.userId, userID),
            isNotNull(userDesktopState.desktopBackgroundKey),
          ),
        )
        .orderBy(desc(userDesktopState.updatedAt))
        .limit(1);
      const key = rows[0]?.desktopBackgroundKey;
      return {
        desktopBackgroundKey: isDesktopBackgroundKey(key) ? key : defaultDesktopBackgroundKey,
      };
    },
  };
}
