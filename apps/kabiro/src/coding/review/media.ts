import { and, eq, inArray, isNull, sql as expression } from "drizzle-orm";
import { z } from "zod";
import type { createDatabase, DbExecutor } from "#db/client";
import { notifyChangeById } from "#db/invalidation";
import { installationSetting, reviewMedia, workspace } from "#db/schema";
import type { ReviewCue } from "#domain/review";
import { activeRuns } from "../../agents/active-runs";
import { createPrivateObjects, type PrivateObjects } from "../../platform/storage/objects";
import { CommandError } from "../../shared/command-error";
import { runBounded } from "../../shared/run-bounded";
import { reviewChangeIn } from "./controller";

export const maximumRecordingBytes = 96 * 1024 * 1024;
const stillContextInput = z.discriminatedUnion("source", [
  z.strictObject({
    source: z.literal("recording"),
    recordingId: z.uuid(),
    timestampMs: z.number().int().nonnegative(),
  }),
  z.strictObject({ source: z.literal("preview"), attemptId: z.uuid() }),
]);
const mediaContentType = (kind: string) => (kind === "still" ? "image/jpeg" : "video/webm");

export function createReviewMedia(
  database: ReturnType<typeof createDatabase>,
  objects: PrivateObjects = createPrivateObjects(),
) {
  const client = database.client;
  const db = database.db;
  let cachedPrefix: string | null = null;
  async function storagePrefix(): Promise<string> {
    if (cachedPrefix) return cachedPrefix;
    const [row] = await db
      .select({ key: installationSetting.key, payload: installationSetting.payload })
      .from(installationSetting)
      .where(eq(installationSetting.key, "attachment_storage"))
      .limit(1);
    if (!row) throw new Error("Installation storage identity is unavailable");
    const id =
      row.payload && typeof row.payload === "object" && typeof row.payload["id"] === "string"
        ? row.payload["id"]
        : "";
    cachedPrefix = `kabiro-review/${id || row.key}/`;
    return cachedPrefix;
  }
  const key = async (id: string) => `${await storagePrefix()}${z.uuid().parse(id).toLowerCase()}`;

  async function requireStageIntent(id: string, bytes: number) {
    if (bytes < 1 || bytes > maximumRecordingBytes)
      throw new CommandError("conflict", "Media publication exceeds its size bound");
    const [intent] = await db
      .select({ state: reviewMedia.state, kind: reviewMedia.kind })
      .from(reviewMedia)
      .where(eq(reviewMedia.id, id))
      .limit(1);
    if (!intent || !["intended", "recording", "complete"].includes(intent.state))
      throw new CommandError("conflict", "Media publication is no longer current");
    return intent;
  }

  async function stage(id: string, data: Uint8Array) {
    const intent = await requireStageIntent(id, data.byteLength);
    if (intent.state !== "complete")
      await objects.put(await key(id), data, mediaContentType(intent.kind));
    return { id, bytes: data.byteLength };
  }

  async function stageStream(
    id: string,
    body: ReadableStream<Uint8Array>,
    bytes: number,
    signal?: AbortSignal,
  ) {
    try {
      const intent = await requireStageIntent(id, bytes);
      if (intent.state === "complete") {
        await body.cancel().catch(() => {});
        return { id, bytes };
      }
      const [targetKey, mediaType] = [await key(id), mediaContentType(intent.kind)];
      if (objects.putStream)
        await objects.putStream(targetKey, body, {
          mediaType,
          contentLength: bytes,
          ...(signal ? { signal } : {}),
        });
      else
        await objects.put(
          targetKey,
          new Uint8Array(await new Response(body).arrayBuffer()),
          mediaType,
        );
      return { id, bytes };
    } catch (cause) {
      await body.cancel().catch(() => {});
      throw cause;
    }
  }

  async function complete(
    proof: { id: string; bytes: number },
    durationMs: number | undefined,
    tx: DbExecutor,
    note?: "Unchanged frames shortened.",
    cues?: readonly ReviewCue[],
  ) {
    const [completed] = await tx
      .update(reviewMedia)
      .set({
        state: "complete",
        byteLength: proof.bytes,
        durationMs: durationMs ?? null,
        reason: note ?? null,
        ...(cues?.length ? { sourceContext: { cues } } : {}),
      })
      .where(
        and(eq(reviewMedia.id, proof.id), inArray(reviewMedia.state, ["intended", "recording"])),
      )
      .returning({ ticketId: reviewMedia.ticketId });
    if (completed) await notifyChangeById(tx, completed.ticketId, { reviewOnly: true });
  }

  return {
    stage,
    stageStream,
    complete,
    async publish(id: string, data: Uint8Array, durationMs?: number) {
      const proof = await stage(id, data);
      await database.db.transaction((tx) => complete(proof, durationMs, tx));
    },
    async still(
      ticketID: string,
      userID: string,
      context: unknown,
      data: Uint8Array,
      uploadID: string = crypto.randomUUID(),
    ) {
      const input = stillContextInput.parse(context);
      if (
        data.byteLength < 2 ||
        data.byteLength > 2_097_152 ||
        data[0] !== 0xff ||
        data[1] !== 0xd8
      )
        throw new CommandError("conflict", "Use a JPEG frame up to 2 MiB");
      const id = z.uuid().parse(uploadID).toLowerCase();
      await reviewChangeIn(database.db, ticketID, userID, true);
      let [commitSHA, workspaceID]: [string | undefined, string | null] = [undefined, null];
      if (input.source === "preview") {
        const [ws] = await db
          .select({ commitSHA: workspace.revision })
          .from(workspace)
          .where(and(eq(workspace.id, input.attemptId), eq(workspace.ticketId, ticketID)))
          .limit(1);
        [commitSHA, workspaceID] = [ws?.commitSHA, input.attemptId];
      } else {
        const [rec] = await db
          .select({
            commitSHA: reviewMedia.commitSha,
            workspaceID: reviewMedia.workspaceId,
            duration: reviewMedia.durationMs,
          })
          .from(reviewMedia)
          .where(
            and(
              eq(reviewMedia.id, input.recordingId),
              eq(reviewMedia.ticketId, ticketID),
              eq(reviewMedia.kind, "recording"),
              inArray(reviewMedia.state, ["complete", "deleted"]),
            ),
          )
          .limit(1);
        if (rec && input.timestampMs > (rec.duration ?? 0) + 100)
          throw new CommandError("conflict", "Frame timestamp exceeds the original recording");
        [commitSHA, workspaceID] = [rec?.commitSHA, rec?.workspaceID ?? null];
      }
      if (!commitSHA)
        throw new CommandError("conflict", "Original review context is no longer available");
      const sourceContext =
        input.source === "preview"
          ? {
              ...input,
              checkoutState: "unverified",
              commitMeaning: "runtime-attempt-basis-not-a-clean-checkout-proof",
            }
          : input;
      await objects.put(await key(id), data, mediaContentType("still"));
      await db.transaction(async (tx) => {
        const [inserted] = await tx
          .insert(reviewMedia)
          .values({
            id,
            ticketId: ticketID,
            createdBy: userID,
            kind: "still",
            commitSha: commitSHA as string,
            workspaceId: workspaceID,
            sourceContext,
            byteLength: data.byteLength,
            state: "complete",
          })
          .onConflictDoNothing()
          .returning({ id: reviewMedia.id });
        if (inserted) await notifyChangeById(tx, ticketID, { reviewOnly: true });
      });
      return { id };
    },
    async read(
      ticketID: string,
      userID: string,
      id: string,
      range: string | null,
      ifNoneMatch?: string | null,
    ) {
      const mediaID = z.uuid().parse(id);
      await reviewChangeIn(db, ticketID, userID, false);
      const [media] = await db
        .select({ kind: reviewMedia.kind, bytes: reviewMedia.byteLength })
        .from(reviewMedia)
        .where(
          and(
            eq(reviewMedia.id, mediaID),
            eq(reviewMedia.ticketId, ticketID),
            eq(reviewMedia.state, "complete"),
          ),
        )
        .limit(1);
      if (!media || media.bytes === null) return new Response(null, { status: 404 });
      const etag = `"${mediaID}"`;
      const headers = new Headers({
        "content-type": mediaContentType(media.kind),
        "cache-control": "private, max-age=31536000, immutable",
        etag,
        "x-content-type-options": "nosniff",
        "accept-ranges": "bytes",
      });
      if (
        !range &&
        ifNoneMatch
          ?.split(",")
          .some((v) => v.trim() === "*" || v.trim().replace(/^W\//, "") === etag)
      )
        return new Response(null, { status: 304, headers });
      let requested: { start: number; end: number } | undefined;
      if (range) {
        const m = /^bytes=(\d+)-(\d*)$/.exec(range);
        const [start, end] = [Number(m?.[1]), m?.[2] ? Number(m[2]) : media.bytes - 1];
        if (
          !m ||
          !Number.isSafeInteger(start) ||
          !Number.isSafeInteger(end) ||
          start < 0 ||
          end < start ||
          end >= media.bytes
        )
          return new Response(null, {
            status: 416,
            headers: { "content-range": `bytes */${media.bytes}` },
          });
        headers.set("content-range", `bytes ${start}-${end}/${media.bytes}`);
        headers.set("content-length", String(end - start + 1));
        requested = { start, end };
      } else headers.set("content-length", String(media.bytes));
      const response = await objects.open(await key(mediaID), requested);
      if (response.status === 404) {
        await response.body?.cancel();
        return new Response(null, { status: 404 });
      }
      return new Response(response.body, { status: requested ? 206 : 200, headers });
    },
    async bytes(id: string) {
      const [media] = await db
        .select({ id: reviewMedia.id })
        .from(reviewMedia)
        .where(and(eq(reviewMedia.id, z.uuid().parse(id)), eq(reviewMedia.state, "complete")))
        .limit(1);
      if (!media) throw new CommandError("unavailable", "Review media is unavailable.");
      return objects.read(await key(id));
    },
    async sweep() {
      const activeTicketIDs = [
        ...new Set(
          activeRuns
            .all()
            .map((r) => r.changeId ?? r.ticketId)
            .filter((id): id is string => Boolean(id)),
        ),
      ];
      const affected = await client<{ ticketId: string }[]>`
        WITH expired_rec AS (
          UPDATE kabiro.review_media m SET state='deleted'
          WHERE m.kind='recording' AND m.state='complete' AND (
            EXISTS (SELECT 1 FROM kabiro.review_media n WHERE n.ticket_id=m.ticket_id AND n.kind='recording' AND n.state='complete' AND (n.created_at, n.id) > (m.created_at, m.id))
            OR EXISTS (SELECT 1 FROM kabiro.ticket t WHERE t.id=m.ticket_id AND (t.delivery_state='delivered' OR t.state='cancelled') AND COALESCE(t.delivered_at, t.updated_at) < now() - interval '30 days')
          ) RETURNING m.ticket_id
        ), expired_still AS (
          UPDATE kabiro.review_media m SET state='deleted'
          WHERE m.kind='still' AND m.state IN ('intended','complete') AND m.created_at < now() - interval '1 day'
            AND NOT EXISTS (SELECT 1 FROM kabiro.review_feedback f WHERE f.media_id=m.id) RETURNING m.ticket_id
        ), interrupted AS (
          UPDATE kabiro.review_media m SET state='unavailable', reason='Recording interrupted. Review results are separate.'
          WHERE m.kind='recording' AND m.state IN ('intended','recording')
            AND NOT (m.ticket_id = ANY(${activeTicketIDs}::uuid[]))
          RETURNING m.ticket_id
        )
        SELECT DISTINCT ticket_id AS "ticketId" FROM (SELECT ticket_id FROM expired_rec UNION ALL SELECT ticket_id FROM expired_still UNION ALL SELECT ticket_id FROM interrupted) u`;
      for (const { ticketId } of affected)
        await notifyChangeById(database.db, ticketId, { reviewOnly: true });
      const deleted = await db
        .select({ id: reviewMedia.id })
        .from(reviewMedia)
        .where(
          and(
            inArray(reviewMedia.state, ["deleted", "unavailable"]),
            isNull(reviewMedia.objectDeletedAt),
          ),
        )
        .limit(64);
      let purgedCount = 0;
      if (deleted.length) {
        const prefix = await storagePrefix();
        const purged: string[] = [];
        let purgeError: unknown;
        await runBounded(deleted, 8, async (item) => {
          try {
            await objects.remove(`${prefix}${z.uuid().parse(item.id).toLowerCase()}`);
            purged.push(item.id);
          } catch (cause) {
            purgeError ??= cause;
          }
        });
        if (purged.length)
          await db
            .update(reviewMedia)
            .set({ objectDeletedAt: expression`now()` })
            .where(
              and(
                inArray(reviewMedia.id, purged),
                inArray(reviewMedia.state, ["deleted", "unavailable"]),
                isNull(reviewMedia.objectDeletedAt),
              ),
            );
        if (purgeError !== undefined) throw purgeError;
        purgedCount = purged.length;
      }
      return purgedCount > 0 || affected.length > 0;
    },
  };
}
