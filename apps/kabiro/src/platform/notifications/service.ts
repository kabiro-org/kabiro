import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import type { InboxPushEvent } from "#db/invalidation";
import { authUser, inboxItem, pushSubscription, ticket } from "#db/schema";
import { CommandError } from "../../shared/command-error";
import { createTaskSupervisor } from "../../shared/supervisor";
import { logFailure } from "../server/failure-log";
import {
  deriveVapidKeyPair,
  sendWebPush,
  type VapidKeyPair,
  validatePushEndpoint,
  validatePushSubscriptionKeys,
  type WebPushFetch,
  type WebPushLookup,
  type WebPushPayload,
} from "./web-push";

const MAX_SUBSCRIPTIONS_PER_USER = 20;
const GLOBAL_PUSH_CONCURRENCY = 6;
const MAX_QUEUED_PUSH_DELIVERIES = 256;

export type PushSubscriptionSummary = {
  readonly id: string;
  readonly endpoint: string;
  readonly deviceLabel: string;
  readonly createdAt: string;
  readonly lastUsedAt: string | null;
};

export type PushNotificationConfig = {
  readonly vapidPublicKey: string;
  readonly subscriptions: readonly PushSubscriptionSummary[];
};

export type PushSubscriptionWriteInput = {
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth: string;
  readonly deviceLabel?: string | undefined;
};

function sanitizeDeviceLabel(raw: string | undefined): string {
  const cleaned = raw?.trim().replace(/\s+/g, " ").slice(0, 80);
  return cleaned || "This device";
}

function inboxPushTargetURL(event: InboxPushEvent): string {
  if (event.ticketId) {
    return `/projects/${encodeURIComponent(event.projectId)}/tickets/${encodeURIComponent(event.ticketId)}`;
  }
  return `/projects/${encodeURIComponent(event.projectId)}`;
}

export function createPushNotificationService(
  database: ReturnType<typeof createDatabase>,
  options: {
    readonly signingSecret: string;
    readonly kabiroOrigin: string;
    readonly fetchImpl?: WebPushFetch;
    readonly lookupImpl?: WebPushLookup;
    readonly keyPair?: VapidKeyPair;
  },
) {
  const { db } = database;
  const keyPair =
    options.keyPair ?? deriveVapidKeyPair(options.signingSecret, options.kabiroOrigin);
  const supervisor = createTaskSupervisor({
    onError: (cause) =>
      logFailure("Web push dispatch failed", cause, { component: "push-notifications" }),
  });

  // Shared global semaphore so concurrent inbox bursts stay bounded across all events.
  let activeDeliveries = 0;
  const waiters: Array<() => void> = [];
  const acquireSlot = async (signal: AbortSignal): Promise<boolean> => {
    if (signal.aborted) return false;
    if (activeDeliveries < GLOBAL_PUSH_CONCURRENCY) {
      activeDeliveries++;
      return true;
    }
    if (waiters.length >= MAX_QUEUED_PUSH_DELIVERIES) return false;
    return new Promise<boolean>((resolve) => {
      const onAbort = () => {
        const idx = waiters.indexOf(grant);
        if (idx >= 0) waiters.splice(idx, 1);
        resolve(false);
      };
      const grant = () => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) return resolve(false);
        activeDeliveries++;
        resolve(true);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      waiters.push(grant);
    });
  };
  const releaseSlot = () => {
    activeDeliveries = Math.max(0, activeDeliveries - 1);
    const next = waiters.shift();
    if (next) next();
  };

  async function listSubscriptions(userID: string): Promise<PushSubscriptionSummary[]> {
    const rows = await db
      .select({
        id: pushSubscription.id,
        endpoint: pushSubscription.endpoint,
        deviceLabel: pushSubscription.deviceLabel,
        createdAt: pushSubscription.createdAt,
        lastUsedAt: pushSubscription.lastUsedAt,
      })
      .from(pushSubscription)
      .where(eq(pushSubscription.userId, userID))
      .orderBy(desc(pushSubscription.createdAt));
    return rows.map((r) => ({
      id: r.id,
      endpoint: r.endpoint,
      deviceLabel: r.deviceLabel,
      createdAt: r.createdAt.toISOString(),
      lastUsedAt: r.lastUsedAt?.toISOString() ?? null,
    }));
  }

  async function deliverToRow(
    row: {
      readonly id: string;
      readonly endpoint: string;
      readonly p256dh: string;
      readonly auth: string;
    },
    payload: WebPushPayload,
    signal?: AbortSignal,
  ) {
    const result = await sendWebPush(row, payload, keyPair, {
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      ...(options.lookupImpl ? { lookupImpl: options.lookupImpl } : {}),
      ...(signal ? { signal } : {}),
    });
    if (result.status === "gone") {
      await db.delete(pushSubscription).where(eq(pushSubscription.id, row.id));
    } else if (result.status === "sent") {
      await db
        .update(pushSubscription)
        .set({ lastUsedAt: new Date() })
        .where(eq(pushSubscription.id, row.id));
    }
    return result;
  }

  return {
    vapidPublicKey: keyPair.publicKey,

    async getConfig(userID: string): Promise<PushNotificationConfig> {
      return {
        vapidPublicKey: keyPair.publicKey,
        subscriptions: await listSubscriptions(userID),
      };
    },

    async subscribe(
      userID: string,
      input: PushSubscriptionWriteInput,
    ): Promise<PushSubscriptionSummary> {
      let endpoint: string;
      try {
        endpoint = validatePushEndpoint(input.endpoint).href;
        validatePushSubscriptionKeys(input.p256dh, input.auth);
      } catch (cause) {
        throw new CommandError(
          "invalid",
          cause instanceof Error ? cause.message : "Invalid push subscription",
        );
      }
      const deviceLabel = sanitizeDeviceLabel(input.deviceLabel);
      const now = new Date();
      // Atomic transaction: upsert first, then verify per-user cap so concurrent registrations
      // cannot race past MAX_SUBSCRIPTIONS_PER_USER (rollback undoes the insert on overflow).
      const saved = await db.transaction(async (tx) => {
        const [row] = await tx
          .insert(pushSubscription)
          .values({
            id: crypto.randomUUID(),
            userId: userID,
            endpoint,
            p256dh: input.p256dh,
            auth: input.auth,
            deviceLabel,
            lastUsedAt: null,
            createdAt: now,
          })
          .onConflictDoUpdate({
            target: pushSubscription.endpoint,
            set: {
              userId: userID,
              p256dh: input.p256dh,
              auth: input.auth,
              deviceLabel,
              lastUsedAt: now,
            },
          })
          .returning({
            id: pushSubscription.id,
            endpoint: pushSubscription.endpoint,
            deviceLabel: pushSubscription.deviceLabel,
            createdAt: pushSubscription.createdAt,
            lastUsedAt: pushSubscription.lastUsedAt,
          });
        const [counted] = await tx
          .select({ count: sql<number>`count(*)::int` })
          .from(pushSubscription)
          .where(eq(pushSubscription.userId, userID));
        if ((counted?.count ?? 0) > MAX_SUBSCRIPTIONS_PER_USER) {
          throw new CommandError(
            "invalid",
            `You can register up to ${MAX_SUBSCRIPTIONS_PER_USER} devices for push notifications. Remove an unused device first.`,
          );
        }
        return row;
      });
      if (!saved) throw new CommandError("unavailable", "Could not save push subscription.");
      return {
        id: saved.id,
        endpoint: saved.endpoint,
        deviceLabel: saved.deviceLabel,
        createdAt: saved.createdAt.toISOString(),
        lastUsedAt: saved.lastUsedAt?.toISOString() ?? null,
      };
    },

    async unsubscribe(
      userID: string,
      target: { readonly id?: string | undefined; readonly endpoint?: string | undefined },
    ): Promise<{ readonly removed: boolean }> {
      const where = target.id
        ? and(eq(pushSubscription.id, target.id), eq(pushSubscription.userId, userID))
        : target.endpoint
          ? and(eq(pushSubscription.endpoint, target.endpoint), eq(pushSubscription.userId, userID))
          : undefined;
      if (!where) throw new CommandError("invalid", "Specify a push subscription to remove.");
      const deleted = await db
        .delete(pushSubscription)
        .where(where)
        .returning({ id: pushSubscription.id });
      return { removed: deleted.length > 0 };
    },

    async sendTest(
      userID: string,
      endpoint: string,
      locale: "en" | "de" = "en",
    ): Promise<{ readonly status: "sent" | "gone" | "failed" }> {
      const [row] = await db
        .select({
          id: pushSubscription.id,
          endpoint: pushSubscription.endpoint,
          p256dh: pushSubscription.p256dh,
          auth: pushSubscription.auth,
        })
        .from(pushSubscription)
        .where(and(eq(pushSubscription.userId, userID), eq(pushSubscription.endpoint, endpoint)))
        .limit(1);
      if (!row) throw new CommandError("not-found", "Push subscription not found on this device.");
      const result = await deliverToRow(row, {
        title: "Kabiro",
        body:
          locale === "de"
            ? "Desktop-Benachrichtigungen sind auf diesem Gerät aktiv."
            : "Desktop notifications are active on this device.",
        url: "/settings",
        tag: "kabiro-push-test",
      });
      if (result.status === "gone") {
        throw new CommandError(
          "not-found",
          "This browser subscription expired. Enable desktop notifications again to reconnect.",
        );
      }
      if (result.status === "failed") {
        throw new CommandError("unavailable", result.reason);
      }
      return { status: result.status };
    },

    dispatchInboxPush(event: InboxPushEvent): void {
      if (supervisor.isClosed()) return;
      const userIds = [...new Set(event.userIds.filter(Boolean))];
      if (!userIds.length) return;
      void supervisor.spawn(async (signal) => {
        const subscriptions = await db
          .select({
            id: pushSubscription.id,
            userId: pushSubscription.userId,
            endpoint: pushSubscription.endpoint,
            p256dh: pushSubscription.p256dh,
            auth: pushSubscription.auth,
          })
          .from(pushSubscription)
          .innerJoin(authUser, eq(authUser.id, pushSubscription.userId))
          .where(and(inArray(pushSubscription.userId, userIds), isNull(authUser.disabledAt)));
        if (!subscriptions.length || signal.aborted) return;

        const subscribedUsers = [...new Set(subscriptions.map((s) => s.userId))];
        const counts = await db
          .select({
            userId: inboxItem.userId,
            count: sql<number>`count(*)::int`,
          })
          .from(inboxItem)
          .leftJoin(ticket, eq(ticket.id, inboxItem.ticketId))
          .where(
            and(
              inArray(inboxItem.userId, subscribedUsers),
              eq(inboxItem.needsAction, true),
              isNull(ticket.trashedAt),
            ),
          )
          .groupBy(inboxItem.userId);
        const countByUser = new Map(counts.map((c) => [c.userId, c.count]));
        const url = inboxPushTargetURL(event);

        await Promise.all(
          subscriptions.map(async (sub) => {
            if (!(await acquireSlot(signal))) return;
            try {
              await deliverToRow(
                sub,
                {
                  title: event.title,
                  body: event.preview,
                  url,
                  tag: `kabiro:${event.itemKey}`,
                  badgeCount: countByUser.get(sub.userId) ?? 1,
                },
                signal,
              );
            } catch (cause) {
              if (!signal.aborted) {
                logFailure("Web push delivery failed", cause, {
                  component: "push-notifications",
                  subscriptionId: sub.id,
                });
              }
            } finally {
              releaseSlot();
            }
          }),
        );
      });
    },

    close() {
      return supervisor.close();
    },
  };
}
