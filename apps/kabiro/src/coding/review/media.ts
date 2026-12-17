import { createHash } from "node:crypto";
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
  z.strictObject({
    source: z.literal("preview"),
    attemptId: z.uuid(),
    representation: z.enum(["original", "dom-reconstruction"]).optional(),
  }),
]);
type StillInput = z.output<typeof stillContextInput>;
type StillRow = {
  changeID: string;
  author: string | null;
  kind: string;
  context: Record<string, unknown>;
  sha: string | null;
  state: string;
};

const mediaContentType = (kind: string) => (kind === "still" ? "image/jpeg" : "video/webm");
const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

// Parse JPEG dimensions without trusting the browser's supplied MIME or size.
export function jpegDimensions(data: Uint8Array) {
  if (data[0] !== 0xff || data[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 9 < data.length) {
    if (data[offset++] !== 0xff) return null;
    const marker = data[offset++];
    if (marker === undefined || marker === 0xda || marker === 0xd9) return null;
    const length = (data[offset] ?? 0) * 256 + (data[offset + 1] ?? 0);
    if (length < 2 || offset + length > data.length) return null;
    if ([0xc0, 0xc1, 0xc2].includes(marker))
      return {
        width: (data[offset + 5] ?? 0) * 256 + (data[offset + 6] ?? 0),
        height: (data[offset + 3] ?? 0) * 256 + (data[offset + 4] ?? 0),
      };
    offset += length;
  }
  return null;
}

function assertPublishableMediaIntent(
  intent: { state: string; sha: string | null } | undefined,
  sha: string,
): "already-complete" | "ready" {
  if (intent?.sha && intent.sha !== sha)
    throw new CommandError("conflict", "Media identity changed its original content");
  if (intent?.state === "complete" && intent.sha === sha) return "already-complete";
  if (!intent || !["intended", "recording"].includes(intent.state))
    throw new CommandError("conflict", "Media publication is no longer current");
  return "ready";
}

async function resolveStillOrigin(
  db: DbExecutor,
  changeID: string,
  input: StillInput,
): Promise<{ commitSHA: string | undefined; attemptID: string | null; page: string | undefined }> {
  if (input.source === "preview") {
    const [attempt] = await db.execute<{ commitSHA: string }>(expression`
      SELECT revision AS "commitSHA" FROM kabiro.runtime_attempt
      WHERE id=${input.attemptId} AND change_id=${changeID}`);
    return { commitSHA: attempt?.commitSHA, attemptID: input.attemptId, page: undefined };
  }
  const [rec] = await db.execute<{
    commitSHA: string;
    attemptID: string | null;
    duration: number;
    session: string | null;
    evidence: unknown;
  }>(expression`
    SELECT m.commit_sha AS "commitSHA", m.runtime_attempt_id AS "attemptID",
      m.duration_ms AS duration, m.browser_session_id AS session, r.evidence
    FROM kabiro.review_media m JOIN kabiro.candidate_review r ON r.id=m.review_id
    WHERE m.id=${input.recordingId} AND m.change_id=${changeID}
      AND m.kind='recording' AND m.state IN ('complete','deleted') AND m.sha256 IS NOT NULL`);
  if (rec && input.timestampMs > rec.duration + 100)
    throw new CommandError("conflict", "Frame timestamp exceeds the original recording");
  const observed = (Array.isArray(rec?.evidence) ? rec.evidence : [])
    .map((item) =>
      item &&
      typeof item === "object" &&
      "context" in item &&
      item.context &&
      typeof item.context === "object"
        ? (item.context as Record<string, unknown>)
        : null,
    )
    .filter(
      (ctx): ctx is Record<string, unknown> =>
        ctx !== null &&
        ctx["sessionId"] === rec?.session &&
        typeof ctx["page"] === "string" &&
        typeof ctx["recordingTimeMs"] === "number" &&
        ctx["recordingTimeMs"] <= input.timestampMs,
    )
    .at(-1);
  return {
    commitSHA: rec?.commitSHA,
    attemptID: rec?.attemptID ?? null,
    page: observed
      ? `Last observed page: ${String(observed["app"])}${String(observed["page"])}`
      : undefined,
  };
}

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
    const sha = sha256(data);
    const proof = { id, sha, bytes: data.byteLength };
    const [intent] = await client<{ state: string; sha: string | null; kind: string }[]>`
      SELECT state, sha256 AS sha, kind FROM kabiro.review_media WHERE id=${id}`;
    if (assertPublishableMediaIntent(intent, sha) === "already-complete") return proof;
    if (data.byteLength < 1 || data.byteLength > maximumRecordingBytes)
      throw new CommandError("conflict", "Media publication exceeds its size bound");
    const [claimed] = await client<{ changeId: string }[]>`
      UPDATE kabiro.review_media SET sha256=${sha}, byte_length=${data.byteLength}
      WHERE id=${id} AND state IN ('intended','recording') AND (sha256 IS NULL OR sha256=${sha})
      RETURNING change_id AS "changeId"`;
    if (!claimed)
      throw new CommandError("conflict", "Media publication changed its original content");
    await notifyChangeById(database.db, claimed.changeId);
    await objects.put(await key(id), data, mediaContentType(intent?.kind ?? "recording"));
    await client`
      UPDATE kabiro.review_media SET object_deleted_at=NULL, deleted_at=clock_timestamp()
      WHERE id=${id} AND state IN ('deleted','unavailable')`;
    return proof;
  }

  async function complete(
    proof: Awaited<ReturnType<typeof stage>>,
    durationMs: number | undefined,
    tx: DbExecutor,
    note?: "Unchanged frames shortened.",
    cues?: readonly ReviewCue[],
  ) {
    const [completed] = await tx.execute<{ changeId: string }>(expression`
      UPDATE kabiro.review_media
      SET state='complete', sha256=${proof.sha}, byte_length=${proof.bytes},
        duration_ms=${durationMs ?? null}, reason=${note ?? null}, completed_at=now()
        ${cues?.length ? expression`, source_context=${JSON.stringify({ cues })}::text::jsonb` : expression``}
      WHERE id=${proof.id} AND state IN ('intended','recording') AND (sha256 IS NULL OR sha256=${proof.sha})
      RETURNING change_id AS "changeId"`);
    if (completed) return notifyChangeById(tx, completed.changeId);
    const [latest] = await tx.execute<{ state: string; sha: string | null }>(expression`
      SELECT state, sha256 AS sha FROM kabiro.review_media WHERE id=${proof.id}`);
    if (assertPublishableMediaIntent(latest, proof.sha) === "already-complete") return;
    throw new CommandError("conflict", "QA recording state changed before completion");
  }

  async function purgeDeletedObjects(): Promise<number> {
    const deleted = await client<{ id: string; deletedAt: string | null }[]>`
      SELECT id, deleted_at::text AS "deletedAt" FROM kabiro.review_media
      WHERE state IN ('deleted','unavailable') AND object_deleted_at IS NULL LIMIT 64`;
    if (!deleted.length) return 0;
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
    return purged.length;
  }

  const selectStill = (db: DbExecutor, id: string) =>
    db.execute<StillRow>(expression`
      SELECT change_id AS "changeID", created_by AS author, kind, source_context AS context, sha256 AS sha, state
      FROM kabiro.review_media WHERE id=${id}`);

  return {
    stage,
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
      const dim = jpegDimensions(data);
      if (
        !dim ||
        dim.width < 1 ||
        dim.height < 1 ||
        data.byteLength > 2_097_152 ||
        dim.width > 2560 ||
        dim.height > 1600
      )
        throw new CommandError("conflict", "Use a JPEG frame up to 2560×1600 and 2 MiB");
      const id = z.uuid().parse(uploadID).toLowerCase();
      const sha = sha256(data);
      await reviewChangeIn(database.db, changeID, userID, true);
      const matchStill = (row: StillRow) => {
        if (
          row.changeID !== changeID ||
          row.author !== userID ||
          row.kind !== "still" ||
          row.sha !== sha ||
          Object.entries(input).some(([k, v]) => row.context?.[k] !== v)
        )
          throw new CommandError("conflict", "Frame upload identity changed input");
        if (!["intended", "complete"].includes(row.state))
          throw new CommandError("conflict", "This unused frame expired. Capture a frame again.");
        return typeof row.context["page"] === "string" ? row.context["page"] : undefined;
      };
      const [previous] = await selectStill(database.db, id);
      if (previous) {
        const previousPage = matchStill(previous);
        if (previous.state === "complete")
          return { id, ...(previousPage ? { page: previousPage } : {}) };
      }
      const origin = await resolveStillOrigin(database.db, changeID, input);
      if (!origin.commitSHA)
        throw new CommandError("conflict", "Original review context is no longer available");
      let page = origin.page;
      const sourceContext = {
        ...input,
        ...(page ? { page } : {}),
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
          INSERT INTO kabiro.review_media(id,change_id,created_by,kind,commit_sha,runtime_attempt_id,source_context,sha256,byte_length,state,completed_at)
          VALUES(${id},${changeID},${userID},'still',${origin.commitSHA as string},${origin.attemptID},${JSON.stringify(sourceContext)}::text::jsonb,${sha},${data.byteLength},'complete',now())
          ON CONFLICT DO NOTHING RETURNING id`);
        if (inserted) return notifyChangeById(tx, changeID);
        const [existing] = await selectStill(tx, id);
        if (!existing) throw new CommandError("conflict", "Frame upload identity changed input");
        page = matchStill(existing);
      });
      return { id, ...(page ? { page } : {}) };
    },
    async read(changeID: string, userID: string, id: string, range: string | null) {
      const mediaID = z.uuid().parse(id);
      await reviewChangeIn(database.db, changeID, userID, false);
      const [media] = await client<{ kind: string; bytes: number }[]>`
        SELECT kind, byte_length AS bytes FROM kabiro.review_media
        WHERE id=${mediaID} AND change_id=${changeID} AND state='complete'`;
      if (!media) return new Response(null, { status: 404 });
      const headers = new Headers({
        "content-type": mediaContentType(media.kind),
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff",
        "accept-ranges": "bytes",
      });
      let requested: { start: number; end: number } | undefined;
      if (range) {
        const m = /^bytes=(\d+)-(\d*)$/.exec(range);
        const start = Number(m?.[1]);
        const end = m?.[2] ? Number(m[2]) : media.bytes - 1;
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
      for (const { changeId } of affected) await notifyChangeById(database.db, changeId);
      return (await purgeDeletedObjects()) > 0 || affected.length > 0;
    },
  };
}
