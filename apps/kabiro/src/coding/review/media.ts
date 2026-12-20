import { sql as expression } from "drizzle-orm";
import { z } from "zod";
import type { createDatabase, DbExecutor } from "#db/client";
import { notifyChangeById } from "#db/invalidation";
import type { ReviewCue } from "#domain/review";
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
  let cachedPrefix: string | null = null;
  async function storagePrefix(): Promise<string> {
    if (cachedPrefix) return cachedPrefix;
    const [row] = await client<{ key: string; id: string | null }[]>`
      SELECT key, NULLIF(payload->>'id', '') AS id FROM kabiro.installation_setting WHERE key='attachment_storage'`;
    if (!row) throw new Error("Installation storage identity is unavailable");
    cachedPrefix = `kabiro-review/${row.id ?? row.key}/`;
    return cachedPrefix;
  }
  const key = async (id: string) => `${await storagePrefix()}${z.uuid().parse(id).toLowerCase()}`;

  async function stage(id: string, data: Uint8Array) {
    if (data.byteLength < 1 || data.byteLength > maximumRecordingBytes)
      throw new CommandError("conflict", "Media publication exceeds its size bound");
    const [intent] = await client<{ state: string; kind: string }[]>`
      SELECT state, kind FROM kabiro.review_media WHERE id=${id}`;
    if (!intent || !["intended", "recording", "complete"].includes(intent.state))
      throw new CommandError("conflict", "Media publication is no longer current");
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
    if (bytes < 1 || bytes > maximumRecordingBytes) {
      await body.cancel().catch(() => {});
      throw new CommandError("conflict", "Media publication exceeds its size bound");
    }
    const [intent] = await client<{ state: string; kind: string }[]>`
      SELECT state, kind FROM kabiro.review_media WHERE id=${id}`;
    if (!intent || !["intended", "recording", "complete"].includes(intent.state)) {
      await body.cancel().catch(() => {});
      throw new CommandError("conflict", "Media publication is no longer current");
    }
    if (intent.state !== "complete") {
      try {
        const targetKey = await key(id);
        const mediaType = mediaContentType(intent.kind);
        if (objects.putStream) {
          await objects.putStream(targetKey, body, {
            mediaType,
            contentLength: bytes,
            ...(signal ? { signal } : {}),
          });
        } else {
          const data = new Uint8Array(await new Response(body).arrayBuffer());
          await objects.put(targetKey, data, mediaType);
        }
      } catch (cause) {
        await body.cancel().catch(() => {});
        throw cause;
      }
    } else {
      await body.cancel().catch(() => {});
    }
    return { id, bytes };
  }

  async function complete(
    proof: { id: string; bytes: number },
    durationMs: number | undefined,
    tx: DbExecutor,
    note?: "Unchanged frames shortened.",
    cues?: readonly ReviewCue[],
  ) {
    const [completed] = await tx.execute<{ changeId: string }>(expression`
      UPDATE kabiro.review_media
      SET state='complete', byte_length=${proof.bytes}, duration_ms=${durationMs ?? null}, reason=${note ?? null}
        ${cues?.length ? expression`, source_context=${JSON.stringify({ cues })}::text::jsonb` : expression``}
      WHERE id=${proof.id} AND state IN ('intended','recording') RETURNING change_id AS "changeId"`);
    if (completed) await notifyChangeById(tx, completed.changeId, { reviewOnly: true });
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
      changeID: string,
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
      await reviewChangeIn(database.db, changeID, userID, true);
      let commitSHA: string | undefined;
      let attemptID: string | null = null;
      if (input.source === "preview") {
        const [a] = await database.db.execute<{ commitSHA: string }>(expression`
          SELECT revision AS "commitSHA" FROM kabiro.runtime_attempt WHERE id=${input.attemptId} AND change_id=${changeID}`);
        [commitSHA, attemptID] = [a?.commitSHA, input.attemptId];
      } else {
        const [rec] = await database.db.execute<{
          commitSHA: string;
          attemptID: string | null;
          duration: number;
        }>(expression`
          SELECT commit_sha AS "commitSHA", runtime_attempt_id AS "attemptID", duration_ms AS duration
          FROM kabiro.review_media WHERE id=${input.recordingId} AND change_id=${changeID}
            AND kind='recording' AND state IN ('complete','deleted')`);
        if (rec && input.timestampMs > rec.duration + 100)
          throw new CommandError("conflict", "Frame timestamp exceeds the original recording");
        [commitSHA, attemptID] = [rec?.commitSHA, rec?.attemptID ?? null];
      }
      if (!commitSHA)
        throw new CommandError("conflict", "Original review context is no longer available");
      const sourceContext = {
        ...input,
        ...(input.source === "preview"
          ? {
              checkoutState: "unverified",
              commitMeaning: "runtime-attempt-basis-not-a-clean-checkout-proof",
            }
          : {}),
      };
      await objects.put(await key(id), data, mediaContentType("still"));
      await database.db.transaction(async (tx) => {
        const [inserted] = await tx.execute<{ id: string }>(expression`
          INSERT INTO kabiro.review_media(id,change_id,created_by,kind,commit_sha,runtime_attempt_id,source_context,byte_length,state)
          VALUES(${id},${changeID},${userID},'still',${commitSHA as string},${attemptID},${JSON.stringify(sourceContext)}::text::jsonb,${data.byteLength},'complete')
          ON CONFLICT DO NOTHING RETURNING id`);
        if (inserted) await notifyChangeById(tx, changeID, { reviewOnly: true });
      });
      return { id };
    },
    async read(
      changeID: string,
      userID: string,
      id: string,
      range: string | null,
      ifNoneMatch?: string | null,
    ) {
      const mediaID = z.uuid().parse(id);
      await reviewChangeIn(database.db, changeID, userID, false);
      const [media] = await client<{ kind: string; bytes: number }[]>`
        SELECT kind, byte_length AS bytes FROM kabiro.review_media
        WHERE id=${mediaID} AND change_id=${changeID} AND state='complete'`;
      if (!media) return new Response(null, { status: 404 });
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
      const [media] = await client<{ id: string }[]>`
        SELECT id FROM kabiro.review_media WHERE id=${z.uuid().parse(id)} AND state='complete'`;
      if (!media) throw new CommandError("unavailable", "Review media is unavailable.");
      return objects.read(await key(id));
    },
    async sweep() {
      const affected = await client<{ changeId: string }[]>`
        WITH expired_rec AS (
          UPDATE kabiro.review_media m SET state='deleted', deleted_at=now()
          WHERE m.kind='recording' AND m.state='complete' AND (
            EXISTS (SELECT 1 FROM kabiro.review_media n WHERE n.change_id=m.change_id AND n.kind='recording' AND n.state='complete' AND (n.created_at, n.id) > (m.created_at, m.id))
            OR EXISTS (SELECT 1 FROM kabiro.change c WHERE c.id=m.change_id AND c.state IN ('delivered','cancelled') AND COALESCE(c.cancelled_at, c.cancel_requested_at) < now() - interval '30 days')
          ) RETURNING m.change_id
        ), expired_still AS (
          UPDATE kabiro.review_media m SET state='deleted', deleted_at=now()
          WHERE m.kind='still' AND m.state IN ('intended','complete') AND m.created_at < now() - interval '1 day'
            AND NOT EXISTS (SELECT 1 FROM kabiro.review_feedback f WHERE f.media_id=m.id)
          RETURNING m.change_id
        ), interrupted AS (
          UPDATE kabiro.review_media m SET state='unavailable', reason='Recording interrupted. Review results are separate.', deleted_at=clock_timestamp()
          WHERE m.kind='recording' AND m.state IN ('intended','recording')
            AND NOT EXISTS (
              SELECT 1 FROM kabiro.browser_session s JOIN kabiro.agent_turn t ON t.id=s.turn_id
              WHERE (m.runtime_attempt_id IS NULL OR s.runtime_attempt_id=m.runtime_attempt_id)
                AND m.browser_session_id IS NOT NULL AND s.id=m.browser_session_id
                AND s.state IN ('intended','active') AND t.state IN ('dispatching','running')
            )
          RETURNING m.change_id
        )
        SELECT DISTINCT change_id AS "changeId" FROM (
          SELECT change_id FROM expired_rec UNION ALL SELECT change_id FROM expired_still UNION ALL SELECT change_id FROM interrupted
        ) u`;
      for (const { changeId } of affected)
        await notifyChangeById(database.db, changeId, { reviewOnly: true });
      const deleted = await client<{ id: string; deletedAt: string | null }[]>`
        SELECT id, deleted_at::text AS "deletedAt" FROM kabiro.review_media
        WHERE state IN ('deleted','unavailable') AND object_deleted_at IS NULL LIMIT 64`;
      let purgedCount = 0;
      if (deleted.length) {
        const prefix = await storagePrefix();
        const purged: { id: string; deletedAt: string | null }[] = [];
        let purgeError: unknown;
        await runBounded(deleted, 8, async (item) => {
          try {
            await objects.remove(`${prefix}${z.uuid().parse(item.id).toLowerCase()}`);
            purged.push(item);
          } catch (cause) {
            purgeError ??= cause;
          }
        });
        if (purged.length)
          await client`
            UPDATE kabiro.review_media m SET object_deleted_at=now()
            FROM unnest(${purged.map((p) => p.id)}::uuid[], ${purged.map((p) => p.deletedAt)}::timestamptz[]) AS t(id, d)
            WHERE m.id=t.id AND m.deleted_at IS NOT DISTINCT FROM t.d`;
        if (purgeError !== undefined) throw purgeError;
        purgedCount = purged.length;
      }
      return purgedCount > 0 || affected.length > 0;
    },
  };
}
