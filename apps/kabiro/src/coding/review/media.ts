import { createCanvas, loadImage } from "@napi-rs/canvas";
import { and, eq, sql as expression, isNotNull, isNull, lt, notExists, or } from "drizzle-orm";
import { z } from "zod";
import type { createDatabase } from "#db/client";
import { notifyChangeById } from "#db/invalidation";
import {
  installationSetting,
  reviewFeedback as RF,
  reviewMedia as RM,
  ticket as T,
} from "#db/schema";
import { createPrivateObjects, type PrivateObjects } from "../../platform/storage/objects";
import { CommandError } from "../../shared/command-error";
import { runBounded } from "../../shared/run-bounded";
import { reviewChangeIn } from "./controller";

const maximumStillBytes = 4 * 1024 * 1024;
const MAX_STAGE_WIDTH = 1280;
const THUMB_WIDTH = 320;
const PNG_RECOMPRESS_THRESHOLD = 120 * 1024;
const ALLOWED_IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

const mediaTypeFor = (sourceContext: unknown) => {
  if (sourceContext && typeof sourceContext === "object") {
    const mt = (sourceContext as Record<string, unknown>)["mediaType"];
    if (typeof mt === "string" && ALLOWED_IMAGE_TYPES.has(mt)) return mt;
  }
  return "image/jpeg";
};

async function optimizeStillAndThumb(
  data: Uint8Array,
  mediaType: "image/jpeg" | "image/png" | "image/webp",
): Promise<{
  fullBytes: Uint8Array;
  fullType: "image/jpeg" | "image/png" | "image/webp";
  thumbBytes: Uint8Array | null;
}> {
  try {
    const img = await loadImage(Buffer.from(data));
    const [w, h] = [img.width, img.height];
    if (w <= 0 || h <= 0) return { fullBytes: data, fullType: mediaType, thumbBytes: null };
    let fullBytes = data;
    let fullType = mediaType;
    if (
      w > MAX_STAGE_WIDTH ||
      (mediaType === "image/png" && data.byteLength > PNG_RECOMPRESS_THRESHOLD)
    ) {
      const scale = Math.min(1, MAX_STAGE_WIDTH / w);
      const canvas = createCanvas(
        Math.max(1, Math.round(w * scale)),
        Math.max(1, Math.round(h * scale)),
      );
      canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
      const encoded = canvas.toBuffer("image/jpeg", 82);
      if (encoded.byteLength < data.byteLength || w > MAX_STAGE_WIDTH) {
        fullBytes = new Uint8Array(encoded);
        fullType = "image/jpeg";
      }
    }
    let thumbBytes: Uint8Array | null = null;
    if (w > THUMB_WIDTH) {
      const scale = THUMB_WIDTH / w;
      const tCanvas = createCanvas(THUMB_WIDTH, Math.max(1, Math.round(h * scale)));
      tCanvas.getContext("2d").drawImage(img, 0, 0, tCanvas.width, tCanvas.height);
      thumbBytes = new Uint8Array(tCanvas.toBuffer("image/jpeg", 72));
    }
    return { fullBytes, fullType, thumbBytes };
  } catch {
    return { fullBytes: data, fullType: mediaType, thumbBytes: null };
  }
}

function parseByteRange(range: string, byteTotal: number): { start: number; end: number } | null {
  const m = /^bytes=(\d+)-(\d*)$/.exec(range);
  const [start, end] = [Number(m?.[1]), m?.[2] ? Number(m[2]) : byteTotal - 1];
  if (
    !m ||
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end < start ||
    end >= byteTotal
  )
    return null;
  return { start, end };
}

function resolveReadTarget(
  mediaID: string,
  media: { bytes: number; sourceContext: unknown },
  thumb: boolean,
) {
  const ctx =
    media.sourceContext && typeof media.sourceContext === "object"
      ? (media.sourceContext as Record<string, unknown>)
      : null;
  const thumbSize =
    thumb && typeof ctx?.["thumbBytes"] === "number" && ctx["thumbBytes"] > 0
      ? ctx["thumbBytes"]
      : null;
  const useThumb = thumbSize !== null;
  return {
    useThumb,
    byteTotal: useThumb ? thumbSize : media.bytes,
    etag: useThumb ? `"${mediaID}-thumb"` : `"${mediaID}"`,
    contentType: useThumb ? "image/jpeg" : mediaTypeFor(media.sourceContext),
  };
}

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
  const thumbKey = async (id: string) => `${await key(id)}-thumb`;

  return {
    async saveScenarioStill(input: {
      ticketID: string;
      reviewID: string;
      commitSha: string;
      workspaceID?: string | null | undefined;
      scenarioId: string;
      phase: "before" | "after";
      page?: string | undefined;
      mediaType: "image/jpeg" | "image/png" | "image/webp";
      data: Uint8Array;
      notify?: boolean | undefined;
    }) {
      if (input.data.byteLength < 16 || input.data.byteLength > maximumStillBytes)
        throw new CommandError("conflict", "Evidence screenshot exceeds its 4 MiB bound");
      const id = crypto.randomUUID();
      const { fullBytes, fullType, thumbBytes } = await optimizeStillAndThumb(
        input.data,
        input.mediaType,
      );
      await Promise.all([
        objects.put(await key(id), fullBytes, fullType),
        ...(thumbBytes ? [objects.put(await thumbKey(id), thumbBytes, "image/jpeg")] : []),
      ]);
      await db.transaction(async (tx) => {
        await tx.insert(RM).values({
          id,
          ticketId: input.ticketID,
          reviewId: input.reviewID,
          commitSha: input.commitSha,
          workspaceId: input.workspaceID ?? null,
          sourceContext: {
            source: "scenario",
            scenarioId: input.scenarioId,
            phase: input.phase,
            mediaType: fullType,
            ...(thumbBytes ? { thumbBytes: thumbBytes.byteLength } : {}),
            ...(input.page ? { page: input.page } : {}),
          },
          byteLength: fullBytes.byteLength,
        });
        if (input.notify !== false)
          await notifyChangeById(tx, input.ticketID, { reviewOnly: true });
      });
      return { id };
    },
    async read(
      ticketID: string,
      userID: string,
      id: string,
      range: string | null,
      ifNoneMatch?: string | null,
      thumb = false,
    ) {
      const mediaID = z.uuid().parse(id);
      await reviewChangeIn(db, ticketID, userID, false);
      const [media] = await db
        .select({ bytes: RM.byteLength, sourceContext: RM.sourceContext })
        .from(RM)
        .where(and(eq(RM.id, mediaID), eq(RM.ticketId, ticketID)))
        .limit(1);
      if (!media || media.bytes === null) return new Response(null, { status: 404 });
      const target = resolveReadTarget(
        mediaID,
        { bytes: media.bytes, sourceContext: media.sourceContext },
        thumb,
      );
      const headers = new Headers({
        "content-type": target.contentType,
        "cache-control": "private, max-age=31536000, immutable",
        etag: target.etag,
        "x-content-type-options": "nosniff",
        "accept-ranges": "bytes",
      });
      if (
        !range &&
        ifNoneMatch
          ?.split(",")
          .some((v) => v.trim() === "*" || v.trim().replace(/^W\//, "") === target.etag)
      )
        return new Response(null, { status: 304, headers });
      let requested: { start: number; end: number } | undefined;
      if (range) {
        const parsedRange = parseByteRange(range, target.byteTotal);
        if (!parsedRange)
          return new Response(null, {
            status: 416,
            headers: { "content-range": `bytes */${target.byteTotal}` },
          });
        headers.set(
          "content-range",
          `bytes ${parsedRange.start}-${parsedRange.end}/${target.byteTotal}`,
        );
        headers.set("content-length", String(parsedRange.end - parsedRange.start + 1));
        requested = parsedRange;
      } else headers.set("content-length", String(target.byteTotal));
      const res = await objects.open(
        target.useThumb ? await thumbKey(mediaID) : await key(mediaID),
        requested,
      );
      if (res.status === 404) {
        await res.body?.cancel();
        return new Response(null, { status: 404 });
      }
      return new Response(res.body, { status: requested ? 206 : 200, headers });
    },
    async sweep() {
      const expired = await db
        .select({ id: RM.id, ticketId: RM.ticketId })
        .from(RM)
        .where(
          and(
            notExists(db.select({ id: RF.id }).from(RF).where(eq(RF.mediaId, RM.id))),
            or(
              and(
                isNotNull(RM.reviewId),
                or(
                  expression`EXISTS (SELECT 1 FROM kabiro.verification v WHERE v.ticket_id=${RM.ticketId} AND v.review_id IS NOT NULL AND v.review_id <> ${RM.reviewId} AND v.created_at > ${RM.createdAt})`,
                  expression`EXISTS (SELECT 1 FROM ${T} t WHERE t.id=${RM.ticketId} AND ((t.merge_sha IS NOT NULL AND t.delivered_at IS NOT NULL) OR t.state='cancelled') AND COALESCE(t.delivered_at, t.updated_at) < now() - interval '30 days')`,
                ),
              ),
              and(isNull(RM.reviewId), lt(RM.createdAt, expression`now() - interval '1 day'`)),
            ),
          ),
        )
        .limit(64);
      const affected = new Set<string>();
      const prefix = expired.length ? await storagePrefix() : "";
      try {
        if (expired.length)
          await runBounded(expired, 8, async (row) => {
            const deleted = await db.transaction(async (tx) => {
              const [deleted] = await tx
                .delete(RM)
                .where(
                  and(
                    eq(RM.id, row.id),
                    notExists(tx.select({ id: RF.id }).from(RF).where(eq(RF.mediaId, RM.id))),
                  ),
                )
                .returning();
              return deleted;
            });
            if (!deleted) return;
            const objId = z.uuid().parse(row.id).toLowerCase();
            let thumbnailRemoved = false;
            try {
              await objects.remove(`${prefix}${objId}-thumb`);
              thumbnailRemoved = true;
              await objects.remove(`${prefix}${objId}`);
              affected.add(deleted.ticketId);
            } catch (cause) {
              try {
                await db.insert(RM).values({
                  ...deleted,
                  sourceContext:
                    thumbnailRemoved &&
                    deleted.sourceContext &&
                    typeof deleted.sourceContext === "object"
                      ? { ...deleted.sourceContext, thumbBytes: 0 }
                      : deleted.sourceContext,
                });
              } catch (rollback) {
                throw new AggregateError(
                  [cause, rollback],
                  "Review media cleanup and manifest restoration failed",
                );
              }
              throw cause;
            }
          });
      } finally {
        for (const ticketId of affected) await notifyChangeById(db, ticketId, { reviewOnly: true });
      }
      return affected.size > 0;
    },
  };
}
