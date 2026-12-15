import { createHash } from "node:crypto";
import {
  and,
  eq,
  exists,
  sql as expression,
  inArray,
  isNotNull,
  isNull,
  lt,
  notExists,
  or,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { notifyChangeById } from "#db/invalidation";
import {
  candidateReview,
  change,
  installationSetting,
  reviewFeedback,
  reviewMedia,
  runtimeAttempt,
} from "#db/schema";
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

const mediaContentType = (kind: string) => (kind === "still" ? "image/jpeg" : "video/webm");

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

function assertMatchingPreviousStill(
  previous: {
    changeID: string;
    author: string | null;
    kind: string;
    context: Record<string, unknown>;
    sha: string | null;
    state: string;
  },
  changeID: string,
  userID: string,
  sha: string,
  input: StillInput,
): string | undefined {
  if (
    previous.changeID !== changeID ||
    previous.author !== userID ||
    previous.kind !== "still" ||
    previous.sha !== sha ||
    Object.entries(input).some(([k, v]) => previous.context?.[k] !== v)
  )
    throw new CommandError("conflict", "Frame upload identity changed input");
  if (!["intended", "complete"].includes(previous.state))
    throw new CommandError("conflict", "This unused frame expired. Capture a frame again.");
  return typeof previous.context["page"] === "string" ? previous.context["page"] : undefined;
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
  db: ReturnType<typeof createDatabase>["db"],
  changeID: string,
  input: StillInput,
): Promise<{ commitSHA: string | undefined; attemptID: string | null; page: string | undefined }> {
  if (input.source === "preview") {
    const [attempt] = await db
      .select({ commitSHA: runtimeAttempt.revision })
      .from(runtimeAttempt)
      .where(and(eq(runtimeAttempt.id, input.attemptId), eq(runtimeAttempt.changeId, changeID)));
    return { commitSHA: attempt?.commitSHA, attemptID: input.attemptId, page: undefined };
  }
  const [recording] = await db
    .select({
      commitSHA: reviewMedia.commitSha,
      attemptID: reviewMedia.runtimeAttemptId,
      duration: expression<number>`${reviewMedia.durationMs}`,
      session: reviewMedia.browserSessionId,
      evidence: expression<unknown>`${candidateReview.evidence}`,
    })
    .from(reviewMedia)
    .innerJoin(candidateReview, eq(candidateReview.id, reviewMedia.reviewId))
    .where(
      and(
        eq(reviewMedia.id, input.recordingId),
        eq(reviewMedia.changeId, changeID),
        eq(reviewMedia.kind, "recording"),
        inArray(reviewMedia.state, ["complete", "deleted"]),
        isNotNull(reviewMedia.sha256),
      ),
    );
  if (recording && input.timestampMs > recording.duration + 100)
    throw new CommandError("conflict", "Frame timestamp exceeds the original recording");
  const decoded = recording?.evidence;
  const observed = (Array.isArray(decoded) ? decoded : [])
    .flatMap((item) => {
      const ctx =
        item &&
        typeof item === "object" &&
        "context" in item &&
        item.context &&
        typeof item.context === "object"
          ? (item.context as Record<string, unknown>)
          : null;
      return ctx &&
        ctx["sessionId"] === recording?.session &&
        typeof ctx["page"] === "string" &&
        typeof ctx["recordingTimeMs"] === "number" &&
        ctx["recordingTimeMs"] <= input.timestampMs
        ? [ctx]
        : [];
    })
    .at(-1);
  return {
    commitSHA: recording?.commitSHA,
    attemptID: recording?.attemptID ?? null,
    page: observed
      ? `Last observed page: ${String(observed["app"])}${String(observed["page"])}`
      : undefined,
  };
}

export function createReviewMedia(
  database: ReturnType<typeof createDatabase>,
  objects: PrivateObjects = createPrivateObjects(),
) {
  let cachedPrefix: string | null = null;
  async function storagePrefix(): Promise<string> {
    if (cachedPrefix) return cachedPrefix;
    const [storage] = await database.db
      .select({ key: installationSetting.key, payload: installationSetting.payload })
      .from(installationSetting)
      .where(eq(installationSetting.key, "attachment_storage"));
    if (!storage) throw new Error("Installation storage identity is unavailable");
    const id =
      typeof storage.payload["id"] === "string" && storage.payload["id"].length > 0
        ? storage.payload["id"]
        : storage.key;
    cachedPrefix = `kabiro-review/${id}/`;
    return cachedPrefix;
  }
  const key = async (id: string) => `${await storagePrefix()}${z.uuid().parse(id).toLowerCase()}`;

  async function stage(id: string, data: Uint8Array) {
    const sha = createHash("sha256").update(data).digest("hex");
    const proof = { id, sha, bytes: data.byteLength };
    const [intent] = await database.db
      .select({ state: reviewMedia.state, sha: reviewMedia.sha256, kind: reviewMedia.kind })
      .from(reviewMedia)
      .where(eq(reviewMedia.id, id));
    if (assertPublishableMediaIntent(intent, sha) === "already-complete") return proof;
    if (data.byteLength < 1 || data.byteLength > maximumRecordingBytes)
      throw new CommandError("conflict", "Media publication exceeds its size bound");
    const [claimed] = await database.db
      .update(reviewMedia)
      .set({ sha256: sha, byteLength: data.byteLength })
      .where(
        and(
          eq(reviewMedia.id, id),
          inArray(reviewMedia.state, ["intended", "recording"]),
          or(isNull(reviewMedia.sha256), eq(reviewMedia.sha256, sha)),
        ),
      )
      .returning({ id: reviewMedia.id, changeId: reviewMedia.changeId });
    if (!claimed)
      throw new CommandError("conflict", "Media publication changed its original content");
    await notifyChangeById(database.db, claimed.changeId);
    await objects.put(await key(id), data, mediaContentType(intent?.kind ?? "recording"));
    await database.db
      .update(reviewMedia)
      .set({ objectDeletedAt: null, deletedAt: expression`clock_timestamp()` })
      .where(and(eq(reviewMedia.id, id), inArray(reviewMedia.state, ["deleted", "unavailable"])));
    return proof;
  }

  async function complete(
    proof: Awaited<ReturnType<typeof stage>>,
    durationMs: number | undefined,
    sql: DatabaseTransaction,
    note?: "Unchanged frames shortened.",
    cues?: readonly ReviewCue[],
  ) {
    const db = drizzleTransaction(sql);
    const [intent] = await db
      .select({ state: reviewMedia.state, sha: reviewMedia.sha256, changeId: reviewMedia.changeId })
      .from(reviewMedia)
      .where(eq(reviewMedia.id, proof.id));
    if (assertPublishableMediaIntent(intent, proof.sha) === "already-complete") return;
    const [completed] = await db
      .update(reviewMedia)
      .set({
        state: "complete",
        sha256: proof.sha,
        byteLength: proof.bytes,
        durationMs: durationMs ?? null,
        reason: note ?? null,
        ...(cues?.length ? { sourceContext: { cues } } : {}),
        completedAt: expression`now()`,
      })
      .where(
        and(eq(reviewMedia.id, proof.id), inArray(reviewMedia.state, ["intended", "recording"])),
      )
      .returning({ id: reviewMedia.id });
    if (!completed) {
      const [latest] = await db
        .select({
          state: reviewMedia.state,
          sha: reviewMedia.sha256,
          changeId: reviewMedia.changeId,
        })
        .from(reviewMedia)
        .where(eq(reviewMedia.id, proof.id));
      if (assertPublishableMediaIntent(latest, proof.sha) === "already-complete") return;
      throw new CommandError("conflict", "QA recording state changed before completion");
    }
    if (intent) await notifyChangeById(sql, intent.changeId);
  }

  async function purgeDeletedObjects(): Promise<number> {
    const db = database.db;
    const deleted = await db
      .select({
        id: reviewMedia.id,
        deletedAt: expression<string | null>`${reviewMedia.deletedAt}::text`,
      })
      .from(reviewMedia)
      .where(
        and(
          inArray(reviewMedia.state, ["deleted", "unavailable"]),
          isNull(reviewMedia.objectDeletedAt),
        ),
      )
      .limit(64);
    if (!deleted.length) return 0;
    const prefix = await storagePrefix();
    const purged: typeof deleted = [];
    let purgeError: unknown;
    await runBounded(deleted, 8, async (item) => {
      try {
        await objects.remove(`${prefix}${z.uuid().parse(item.id).toLowerCase()}`);
        purged.push(item);
      } catch (cause) {
        purgeError ??= cause;
      }
    });
    if (purged.length) {
      await db
        .update(reviewMedia)
        .set({ objectDeletedAt: expression`now()` })
        .where(
          or(
            ...purged.map((item) =>
              and(
                eq(reviewMedia.id, item.id),
                item.deletedAt === null
                  ? isNull(reviewMedia.deletedAt)
                  : expression`${reviewMedia.deletedAt} IS NOT DISTINCT FROM ${item.deletedAt}::timestamptz`,
              ),
            ),
          ),
        );
    }
    if (purgeError !== undefined) throw purgeError;
    return purged.length;
  }

  const stillSelect = {
    changeID: reviewMedia.changeId,
    author: reviewMedia.createdBy,
    kind: reviewMedia.kind,
    context: expression<Record<string, unknown>>`${reviewMedia.sourceContext}`,
    sha: reviewMedia.sha256,
    state: reviewMedia.state,
  };

  return {
    stage,
    complete,
    async publish(id: string, data: Uint8Array, durationMs?: number) {
      const proof = await stage(id, data);
      await database.client.begin((sql) => complete(proof, durationMs, sql));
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
      const sha = createHash("sha256").update(data).digest("hex");
      await reviewChangeIn(database.client, changeID, userID, true);
      const [previous] = await database.db
        .select(stillSelect)
        .from(reviewMedia)
        .where(eq(reviewMedia.id, id));
      if (previous) {
        const previousPage = assertMatchingPreviousStill(previous, changeID, userID, sha, input);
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
      await database.client.begin(async (sql) => {
        const db = drizzleTransaction(sql);
        const [inserted] = await db
          .insert(reviewMedia)
          .values({
            id,
            changeId: changeID,
            createdBy: userID,
            kind: "still",
            commitSha: origin.commitSHA as string,
            runtimeAttemptId: origin.attemptID,
            sourceContext,
            sha256: sha,
            byteLength: data.byteLength,
            state: "complete",
            completedAt: expression`now()`,
          })
          .onConflictDoNothing()
          .returning({ id: reviewMedia.id });
        if (inserted) return notifyChangeById(sql, changeID);
        const [existing] = await db
          .select(stillSelect)
          .from(reviewMedia)
          .where(eq(reviewMedia.id, id));
        if (!existing) throw new CommandError("conflict", "Frame upload identity changed input");
        page = assertMatchingPreviousStill(existing, changeID, userID, sha, input);
      });
      return { id, ...(page ? { page } : {}) };
    },
    async read(changeID: string, userID: string, id: string, range: string | null) {
      const mediaID = z.uuid().parse(id);
      await reviewChangeIn(database.client, changeID, userID, false);
      const [media] = await database.db
        .select({ kind: reviewMedia.kind, bytes: expression<number>`${reviewMedia.byteLength}` })
        .from(reviewMedia)
        .where(
          and(
            eq(reviewMedia.id, mediaID),
            eq(reviewMedia.changeId, changeID),
            eq(reviewMedia.state, "complete"),
          ),
        );
      if (!media) return new Response(null, { status: 404 });
      const headers = new Headers({
        "content-type": mediaContentType(media.kind),
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff",
        "accept-ranges": "bytes",
      });
      let requested: { start: number; end: number } | undefined;
      if (range) {
        const match = /^bytes=(\d+)-(\d*)$/.exec(range);
        const start = Number(match?.[1]);
        const end = match?.[2] ? Number(match[2]) : media.bytes - 1;
        if (
          !match ||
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
      if (
        response.status !== (requested ? 206 : 200) ||
        response.headers.get("content-length") !== headers.get("content-length") ||
        (requested && response.headers.get("content-range") !== headers.get("content-range"))
      ) {
        await response.body?.cancel();
        throw new CommandError("unavailable", "Stored review media could not be verified.");
      }
      return new Response(response.body, { status: requested ? 206 : 200, headers });
    },
    async bytes(id: string) {
      const [media] = await database.db
        .select({ id: reviewMedia.id })
        .from(reviewMedia)
        .where(and(eq(reviewMedia.id, z.uuid().parse(id)), eq(reviewMedia.state, "complete")));
      if (!media) throw new CommandError("unavailable", "Review media is unavailable.");
      return objects.read(await key(id));
    },
    async sweep() {
      const db = database.db;
      const newer = alias(reviewMedia, "newer");
      const expiredRecordings = await db
        .update(reviewMedia)
        .set({ state: "deleted", deletedAt: expression`now()` })
        .where(
          and(
            eq(reviewMedia.kind, "recording"),
            eq(reviewMedia.state, "complete"),
            or(
              exists(
                db
                  .select({ id: newer.id })
                  .from(newer)
                  .where(
                    and(
                      eq(newer.changeId, reviewMedia.changeId),
                      eq(newer.kind, "recording"),
                      eq(newer.state, "complete"),
                      expression`(${newer.createdAt},${newer.id})>(${reviewMedia.createdAt},${reviewMedia.id})`,
                    ),
                  ),
              ),
              exists(
                db
                  .select({ id: change.id })
                  .from(change)
                  .where(
                    and(
                      eq(change.id, reviewMedia.changeId),
                      inArray(change.state, ["delivered", "cancelled"]),
                      expression`COALESCE(${change.cancelledAt},${change.cancelRequestedAt})<now()-interval '30 days'`,
                    ),
                  ),
              ),
            ),
          ),
        )
        .returning({ changeId: reviewMedia.changeId });
      const expiredStills = await db
        .update(reviewMedia)
        .set({ state: "deleted", deletedAt: expression`now()` })
        .where(
          and(
            eq(reviewMedia.kind, "still"),
            lt(reviewMedia.createdAt, expression`now()-interval '1 day'`),
            inArray(reviewMedia.state, ["intended", "complete"]),
            notExists(
              db
                .select({ id: reviewFeedback.id })
                .from(reviewFeedback)
                .where(eq(reviewFeedback.mediaId, reviewMedia.id)),
            ),
          ),
        )
        .returning({ changeId: reviewMedia.changeId });
      const interruptedRecordings = await db
        .update(reviewMedia)
        .set({
          state: "unavailable",
          reason: "Recording interrupted. Review results are separate.",
          deletedAt: expression`clock_timestamp()`,
        })
        .where(
          and(
            eq(reviewMedia.kind, "recording"),
            inArray(reviewMedia.state, ["intended", "recording"]),
            expression`NOT EXISTS (
              SELECT 1 FROM kabiro.browser_session session
              JOIN kabiro.agent_turn turn ON turn.id = session.turn_id
              WHERE (${reviewMedia.runtimeAttemptId} IS NULL OR session.runtime_attempt_id = ${reviewMedia.runtimeAttemptId})
                AND ${reviewMedia.browserSessionId} IS NOT NULL AND session.id = ${reviewMedia.browserSessionId}
                AND session.state IN ('intended', 'active') AND turn.state IN ('dispatching', 'running')
                AND turn.owner_expires_at > now()
            )`,
          ),
        )
        .returning({ changeId: reviewMedia.changeId });
      for (const changeId of new Set(
        [...expiredRecordings, ...expiredStills, ...interruptedRecordings].map((r) => r.changeId),
      ))
        await notifyChangeById(db, changeId);
      const purgedCount = await purgeDeletedObjects();
      return (
        expiredRecordings.length > 0 ||
        expiredStills.length > 0 ||
        interruptedRecordings.length > 0 ||
        purgedCount > 0
      );
    },
  };
}
