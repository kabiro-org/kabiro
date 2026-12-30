import { and, eq, sql as expression, inArray, lt, notExists, notInArray, or } from "drizzle-orm";
import { z } from "zod";
import type { createDatabase, DbExecutor } from "#db/client";
import { notifyChangeById } from "#db/invalidation";
import {
  installationSetting,
  reviewFeedback as RF,
  reviewMedia as RM,
  ticket as T,
} from "#db/schema";
import { activeRuns } from "../../agents/active-runs";
import type { ReviewCue } from "#domain/review";
import { createPrivateObjects, type PrivateObjects } from "../../platform/storage/objects";
import { CommandError } from "../../shared/command-error";
import { runBounded } from "../../shared/run-bounded";
import { reviewChangeIn } from "./controller";

export const maximumRecordingBytes = 96 * 1024 * 1024;
const stillContextInput = z.strictObject({
  source: z.literal("recording"),
  recordingId: z.uuid(),
  timestampMs: z.number().int().nonnegative(),
});
const mediaTypeFor = (kind: string) => (kind === "still" ? "image/jpeg" : "video/webm");

export function createReviewMedia(
  database: ReturnType<typeof createDatabase>,
  objects: PrivateObjects = createPrivateObjects(),
) {
  const { db } = database;
  let cachedPrefix: string | null = null;
  async function storagePrefix() {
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
      .select({ state: RM.state, kind: RM.kind })
      .from(RM)
      .where(eq(RM.id, id))
      .limit(1);
    if (!intent || !["intended", "recording", "complete"].includes(intent.state))
      throw new CommandError("conflict", "Media publication is no longer current");
    return intent;
  }

  return {
    async stage(id: string, data: Uint8Array) {
      const intent = await requireStageIntent(id, data.byteLength);
      if (intent.state !== "complete")
        await objects.put(await key(id), data, mediaTypeFor(intent.kind));
      return { id, bytes: data.byteLength };
    },
    async stageStream(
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
        const [targetKey, mediaType] = [await key(id), mediaTypeFor(intent.kind)];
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
    },
    async complete(
      proof: { id: string; bytes: number },
      durationMs: number | undefined,
      tx: DbExecutor,
      note?: "Unchanged frames shortened.",
      cues?: readonly ReviewCue[],
    ) {
      const [done] = await tx
        .update(RM)
        .set({
          state: "complete",
          byteLength: proof.bytes,
          durationMs: durationMs ?? null,
          reason: note ?? null,
          ...(cues?.length ? { sourceContext: { cues } } : {}),
        })
        .where(and(eq(RM.id, proof.id), inArray(RM.state, ["intended", "recording"])))
        .returning({ ticketId: RM.ticketId });
      if (done) await notifyChangeById(tx, done.ticketId, { reviewOnly: true });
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
      await reviewChangeIn(db, ticketID, userID, true);
      const [rec] = await db
        .select({ commitSHA: RM.commitSha, workspaceID: RM.workspaceId, duration: RM.durationMs })
        .from(RM)
        .where(
          and(
            eq(RM.id, input.recordingId),
            eq(RM.ticketId, ticketID),
            eq(RM.kind, "recording"),
            eq(RM.state, "complete"),
          ),
        )
        .limit(1);
      if (!rec)
        throw new CommandError("conflict", "Original review context is no longer available");
      if (input.timestampMs > (rec.duration ?? 0) + 100)
        throw new CommandError("conflict", "Frame timestamp exceeds the original recording");
      await objects.put(await key(id), data, mediaTypeFor("still"));
      await db.transaction(async (tx) => {
        const [ins] = await tx
          .insert(RM)
          .values({
            id,
            ticketId: ticketID,
            createdBy: userID,
            kind: "still",
            commitSha: rec.commitSHA,
            workspaceId: rec.workspaceID ?? null,
            sourceContext: input,
            byteLength: data.byteLength,
            state: "complete",
          })
          .onConflictDoNothing()
          .returning({ id: RM.id });
        if (ins) await notifyChangeById(tx, ticketID, { reviewOnly: true });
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
        .select({ kind: RM.kind, bytes: RM.byteLength })
        .from(RM)
        .where(and(eq(RM.id, mediaID), eq(RM.ticketId, ticketID), eq(RM.state, "complete")))
        .limit(1);
      if (!media || media.bytes === null) return new Response(null, { status: 404 });
      const etag = `"${mediaID}"`;
      const headers = new Headers({
        "content-type": mediaTypeFor(media.kind),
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
      const res = await objects.open(await key(mediaID), requested);
      if (res.status === 404) {
        await res.body?.cancel();
        return new Response(null, { status: 404 });
      }
      return new Response(res.body, { status: requested ? 206 : 200, headers });
    },
    async removeObject(id: string) {
      await objects.remove(await key(id));
    },
    async sweep() {
      const activeIDs = [
        ...new Set(
          activeRuns
            .all()
            .map((r) => r.changeId ?? r.ticketId)
            .filter((id): id is string => Boolean(id)),
        ),
      ];
      const [expired, interrupted] = await Promise.all([
        db
          .select({ id: RM.id, ticketId: RM.ticketId })
          .from(RM)
          .where(
            and(
              notExists(db.select({ id: RF.id }).from(RF).where(eq(RF.mediaId, RM.id))),
              or(
                and(
                  eq(RM.kind, "recording"),
                  eq(RM.state, "complete"),
                  or(
                    expression`EXISTS (SELECT 1 FROM kabiro.review_media n WHERE n.ticket_id=${RM.ticketId} AND n.kind='recording' AND n.state='complete' AND (n.created_at, n.id) > (${RM.createdAt}, ${RM.id}))`,
                    expression`EXISTS (SELECT 1 FROM ${T} t WHERE t.id=${RM.ticketId} AND ((t.merge_sha IS NOT NULL AND t.delivered_at IS NOT NULL) OR t.state='cancelled') AND COALESCE(t.delivered_at, t.updated_at) < now() - interval '30 days')`,
                  ),
                ),
                and(
                  eq(RM.kind, "recording"),
                  eq(RM.state, "unavailable"),
                  lt(RM.createdAt, expression`now() - interval '1 day'`),
                ),
                and(
                  eq(RM.kind, "still"),
                  inArray(RM.state, ["intended", "complete"]),
                  lt(RM.createdAt, expression`now() - interval '1 day'`),
                ),
              ),
            ),
          )
          .limit(64),
        db
          .select({ id: RM.id, ticketId: RM.ticketId })
          .from(RM)
          .where(
            and(
              eq(RM.kind, "recording"),
              inArray(RM.state, ["intended", "recording"]),
              ...(activeIDs.length > 0 ? [notInArray(RM.ticketId, activeIDs)] : []),
            ),
          )
          .limit(64),
      ]);
      const affected = new Set<string>();
      const prefix = expired.length || interrupted.length ? await storagePrefix() : "";
      try {
        if (interrupted.length)
          await runBounded(interrupted, 8, async (row) => {
            await objects.remove(`${prefix}${z.uuid().parse(row.id).toLowerCase()}`);
            const [updated] = await db
              .update(RM)
              .set({
                state: "unavailable",
                reason: "Recording interrupted. Review results are separate.",
              })
              .where(and(eq(RM.id, row.id), inArray(RM.state, ["intended", "recording"])))
              .returning({ ticketId: RM.ticketId });
            if (updated) affected.add(updated.ticketId);
          });
        if (expired.length)
          await runBounded(expired, 8, async (row) => {
            await db
              .transaction(async (tx) => {
                const [deleted] = await tx
                  .delete(RM)
                  .where(
                    and(
                      eq(RM.id, row.id),
                      notExists(tx.select({ id: RF.id }).from(RF).where(eq(RF.mediaId, RM.id))),
                    ),
                  )
                  .returning({ ticketId: RM.ticketId });
                if (!deleted) return;
                await objects.remove(`${prefix}${z.uuid().parse(row.id).toLowerCase()}`);
                affected.add(deleted.ticketId);
              })
              .catch(() => {});
          });
      } finally {
        for (const ticketId of affected) await notifyChangeById(db, ticketId, { reviewOnly: true });
      }
      return affected.size > 0;
    },
  };
}
