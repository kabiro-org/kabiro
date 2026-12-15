import type { ReviewCue, VisualReview } from "#domain/review";
import { timedScenarios } from "./panel-state";

type CameraRegion = {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
};

export type CameraTransform = {
  readonly scale: number;
  readonly tx: number;
  readonly ty: number;
};

type CameraShot = {
  readonly startMs: number;
  readonly endMs: number;
  readonly transform: CameraTransform;
  readonly region?: CameraRegion | undefined;
  readonly kind: "action" | "proof" | "wide" | "viewport";
};

type CameraRipple = {
  readonly cx: number;
  readonly cy: number;
  readonly progress: number;
};

export type CameraEvaluation = {
  readonly transform: CameraTransform;
  readonly focusRegion: CameraRegion | undefined;
  readonly ripple: CameraRipple | undefined;
  readonly keyLabel: string | undefined;
  readonly activeCue: ReviewCue | undefined;
};

const REVIEW_PLAYBACK_SPEEDS = [0.75, 1, 1.5, 2] as const;
export type ReviewPlaybackSpeed = (typeof REVIEW_PLAYBACK_SPEEDS)[number];

export type ReviewPlayerPrefs = {
  readonly focusMode: boolean;
  readonly captions: boolean;
  readonly speed: ReviewPlaybackSpeed;
};

const PREFS_STORAGE_KEY = "kabiro.review.player.v1";
const IDENTITY_TRANSFORM: CameraTransform = { scale: 1, tx: 0, ty: 0 };

const LEAD_IN_MS = 450;
const HOLD_MS = 1400;
const TRANSITION_MS = 320;
const CLUSTER_GAP_MS = 2200;
const CLUSTER_DISTANCE = 0.35;
const ACTION_DIFF_WINDOW_MS = 700;
const PROOF_LOOKAHEAD_MS = 1100;
const PROOF_HOLD_MS = 1450;
const MIN_ZOOM_SCALE = 1.35;
const MAX_ZOOM_SCALE = 1.9;
const MAX_VIEWPORT_SCALE = 2.0;
const CONTEXT_PADDING = 2.8;
const RIPPLE_DURATION_MS = 450;
const KEY_BADGE_DURATION_MS = 1100;
const WIDE_CHANGE_RATIO = 0.55;

function clamp(value: number, minVal: number, maxVal: number): number {
  if (minVal >= maxVal) return maxVal;
  return Math.max(minVal, Math.min(maxVal, value));
}

function smoothstep(t: number): number {
  const c = clamp(t, 0, 1);
  return c * c * (3 - 2 * c);
}

function lerpTransform(a: CameraTransform, b: CameraTransform, t: number): CameraTransform {
  const e = smoothstep(t);
  return {
    scale: a.scale + (b.scale - a.scale) * e,
    tx: a.tx + (b.tx - a.tx) * e,
    ty: a.ty + (b.ty - a.ty) * e,
  };
}

function regionCenter(r: CameraRegion): { cx: number; cy: number } {
  return { cx: r.x + r.width / 2, cy: r.y + r.height / 2 };
}

function regionArea(r: CameraRegion): number {
  return r.width * r.height;
}

function unionRegions(a: CameraRegion, b: CameraRegion): CameraRegion {
  const left = Math.min(a.x, b.x);
  const top = Math.min(a.y, b.y);
  const right = Math.min(1, Math.max(a.x + a.width, b.x + b.width));
  const bottom = Math.min(1, Math.max(a.y + a.height, b.y + b.height));
  return {
    x: left,
    y: top,
    width: Math.max(0.001, right - left),
    height: Math.max(0.001, bottom - top),
  };
}

function centerTransform(cx: number, cy: number, scale: number): CameraTransform {
  const s = Math.max(1, scale);
  return {
    scale: s,
    tx: clamp(0.5 - cx * s, 1 - s, 0),
    ty: clamp(0.5 - cy * s, 1 - s, 0),
  };
}

function frameViewport(viewport: CameraRegion | undefined): CameraTransform {
  if (!viewport || (viewport.width >= 0.88 && viewport.height >= 0.82)) {
    return IDENTITY_TRANSFORM;
  }
  const fit = Math.min(1 / Math.max(0.25, viewport.width), 1 / Math.max(0.25, viewport.height));
  const scale = clamp(fit * 0.94, 1, MAX_VIEWPORT_SCALE);
  const { cx, cy } = regionCenter(viewport);
  return centerTransform(cx, cy, scale);
}

function frameTargetRegion(
  region: CameraRegion,
  base: CameraTransform,
  viewport: CameraRegion | undefined,
): CameraTransform {
  const refW = viewport ? viewport.width : 1;
  const refH = viewport ? viewport.height : 1;
  if (region.width > refW * 0.62 || region.height > refH * 0.62) {
    return base;
  }
  const desired = Math.min(
    1 / Math.max(0.05, region.width * CONTEXT_PADDING),
    1 / Math.max(0.05, region.height * CONTEXT_PADDING),
  );
  const scale = Math.max(base.scale, clamp(desired, MIN_ZOOM_SCALE, MAX_ZOOM_SCALE));
  const { cx, cy } = regionCenter(region);
  return centerTransform(cx, cy, scale);
}

function fractionOutsideTransform(region: CameraRegion, transform: CameraTransform): number {
  const viewLeft = -transform.tx / transform.scale;
  const viewTop = -transform.ty / transform.scale;
  const viewRight = (1 - transform.tx) / transform.scale;
  const viewBottom = (1 - transform.ty) / transform.scale;
  const ix = Math.max(
    0,
    Math.min(region.x + region.width, viewRight) - Math.max(region.x, viewLeft),
  );
  const iy = Math.max(
    0,
    Math.min(region.y + region.height, viewBottom) - Math.max(region.y, viewTop),
  );
  const area = regionArea(region);
  if (area <= 0) return 0;
  return 1 - (ix * iy) / area;
}

export function unprojectCameraPoint(
  viewX: number,
  viewY: number,
  transform: CameraTransform,
): { x: number; y: number } {
  const s = transform.scale > 0 ? transform.scale : 1;
  return {
    x: clamp((viewX - transform.tx) / s, 0, 0.999),
    y: clamp((viewY - transform.ty) / s, 0, 0.999),
  };
}

// Keep all foreground shots strictly ordered and non-overlapping, even across
// interleaved viewport shots or proof follow-up shots.
function trimForegroundShotsBefore(shots: CameraShot[], endBeforeMs: number): void {
  for (let i = shots.length - 1; i >= 0; i--) {
    const shot = shots[i];
    if (!shot || shot.kind === "viewport") continue;
    if (shot.startMs >= endBeforeMs) {
      shots.splice(i, 1);
      continue;
    }
    if (shot.endMs > endBeforeMs) {
      shots[i] = { ...shot, endMs: endBeforeMs };
    }
    return;
  }
}

function closeOpenViewportShot(shots: CameraShot[], atMs: number): void {
  for (let j = shots.length - 1; j >= 0; j--) {
    const prev = shots[j];
    if (prev?.kind === "viewport") {
      shots[j] = { ...prev, endMs: Math.max(prev.startMs, Math.min(prev.endMs, atMs)) };
      return;
    }
  }
}

function findImmediateActionDiff(
  ordered: readonly ReviewCue[],
  actionIndex: number,
  actionTimeMs: number,
  consumedDiffs: Set<number>,
): { region: CameraRegion; wide: boolean } | undefined {
  for (let j = actionIndex + 1; j < ordered.length; j++) {
    const next = ordered[j];
    if (!next || next.tMs - actionTimeMs > ACTION_DIFF_WINDOW_MS) break;
    if (next.kind === "click" || next.kind === "fill" || next.kind === "navigate") break;
    if (next.kind !== "diff" || !next.region || consumedDiffs.has(j)) continue;
    consumedDiffs.add(j);
    const ratio = next.changedRatio ?? regionArea(next.region);
    return {
      region: next.region,
      wide: ratio >= WIDE_CHANGE_RATIO || regionArea(next.region) >= WIDE_CHANGE_RATIO,
    };
  }
  return undefined;
}

function resolveProofFollowup(params: {
  ordered: readonly ReviewCue[];
  actionIndex: number;
  actionTimeMs: number;
  startMs: number;
  endMs: number;
  actionTransform: CameraTransform;
  base: CameraTransform;
  viewport: CameraRegion | undefined;
  durationMs: number;
  consumedDiffs: Set<number>;
}): { endMs: number; proofShot: CameraShot | undefined } {
  const {
    ordered,
    actionIndex,
    actionTimeMs,
    startMs,
    endMs,
    actionTransform,
    base,
    viewport,
    durationMs,
    consumedDiffs,
  } = params;
  for (let j = actionIndex + 1; j < ordered.length; j++) {
    const next = ordered[j];
    if (!next || next.tMs - actionTimeMs > PROOF_LOOKAHEAD_MS) break;
    if (next.kind === "click" || next.kind === "fill" || next.kind === "navigate") break;
    if (next.kind !== "diff" || !next.region || consumedDiffs.has(j)) continue;

    consumedDiffs.add(j);
    const ratio = next.changedRatio ?? regionArea(next.region);
    if (ratio >= WIDE_CHANGE_RATIO || regionArea(next.region) >= WIDE_CHANGE_RATIO) {
      return {
        endMs: Math.min(endMs, clamp(next.tMs + 280, startMs + 150, durationMs)),
        proofShot: undefined,
      };
    }
    if (fractionOutsideTransform(next.region, actionTransform) > 0.25) {
      const panAt = clamp(Math.max(actionTimeMs + 300, next.tMs + 180), startMs + 150, durationMs);
      const proofEnd = clamp(next.tMs + PROOF_HOLD_MS, panAt + 150, durationMs);
      return {
        endMs: Math.min(endMs, panAt),
        proofShot:
          proofEnd > panAt
            ? {
                startMs: panAt,
                endMs: proofEnd,
                transform: frameTargetRegion(next.region, base, viewport),
                region: next.region,
                kind: "proof",
              }
            : undefined,
      };
    }
  }
  return { endMs, proofShot: undefined };
}

function mergeClusteredAction(
  shots: readonly CameraShot[],
  cueTimeMs: number,
  region: CameraRegion,
  startMs: number,
): { region: CameraRegion; startMs: number; replaceIdx: number | undefined } {
  let prevIdx = -1;
  for (let i = shots.length - 1; i >= 0; i--) {
    if (shots[i]?.kind !== "viewport") {
      prevIdx = i;
      break;
    }
  }
  const prev = prevIdx >= 0 ? shots[prevIdx] : undefined;
  if (
    prev?.kind !== "action" ||
    !prev.region ||
    cueTimeMs - prev.endMs > CLUSTER_GAP_MS - HOLD_MS
  ) {
    return { region, startMs, replaceIdx: undefined };
  }
  const a = regionCenter(prev.region);
  const b = regionCenter(region);
  if (Math.hypot(a.cx - b.cx, a.cy - b.cy) > CLUSTER_DISTANCE) {
    return { region, startMs, replaceIdx: undefined };
  }
  return {
    region: unionRegions(prev.region, region),
    startMs: prev.startMs,
    replaceIdx: prevIdx,
  };
}

function appendStandaloneDiffShot(
  shots: CameraShot[],
  cue: ReviewCue,
  lastActionMs: number,
  base: CameraTransform,
  viewport: CameraRegion | undefined,
  durationMs: number,
): void {
  if (!cue.region || cue.tMs - lastActionMs <= ACTION_DIFF_WINDOW_MS) return;
  const ratio = cue.changedRatio ?? regionArea(cue.region);
  if (ratio < 0.005 || ratio >= WIDE_CHANGE_RATIO || regionArea(cue.region) >= WIDE_CHANGE_RATIO) {
    return;
  }
  const startMs = clamp(cue.tMs - 250, 0, durationMs);
  const endMs = clamp(cue.tMs + 1350, startMs + 150, durationMs);
  if (endMs <= startMs) return;
  trimForegroundShotsBefore(shots, startMs);
  shots.push({
    startMs,
    endMs,
    transform: frameTargetRegion(cue.region, base, viewport),
    region: cue.region,
    kind: "proof",
  });
}

function planActionShot(params: {
  ordered: readonly ReviewCue[];
  index: number;
  cue: ReviewCue;
  shots: CameraShot[];
  consumedDiffs: Set<number>;
  viewport: CameraRegion | undefined;
  durationMs: number;
}): void {
  const { ordered, index, cue, shots, consumedDiffs, viewport, durationMs } = params;
  const base = frameViewport(viewport);
  let targetRegion = cue.region;
  if (!targetRegion) {
    const immediate = findImmediateActionDiff(ordered, index, cue.tMs, consumedDiffs);
    if (!immediate || immediate.wide) {
      trimForegroundShotsBefore(shots, cue.tMs);
      shots.push({
        startMs: clamp(cue.tMs, 0, durationMs),
        endMs: clamp(cue.tMs + 600, 0, durationMs),
        transform: base,
        kind: "wide",
      });
      return;
    }
    targetRegion = immediate.region;
  }

  const clustered = mergeClusteredAction(
    shots,
    cue.tMs,
    targetRegion,
    clamp(cue.tMs - LEAD_IN_MS, 0, durationMs),
  );
  const actionTransform = frameTargetRegion(clustered.region, base, viewport);
  const { endMs, proofShot } = resolveProofFollowup({
    ordered,
    actionIndex: index,
    actionTimeMs: cue.tMs,
    startMs: clustered.startMs,
    endMs: clamp(cue.tMs + HOLD_MS, 0, durationMs),
    actionTransform,
    base,
    viewport,
    durationMs,
    consumedDiffs,
  });
  if (endMs <= clustered.startMs) return;
  if (clustered.replaceIdx !== undefined) {
    shots.splice(clustered.replaceIdx, 1);
  }
  trimForegroundShotsBefore(shots, clustered.startMs);
  shots.push({
    startMs: clustered.startMs,
    endMs,
    transform: actionTransform,
    region: clustered.region,
    kind: "action",
  });
  if (proofShot) shots.push(proofShot);
}

export function planCameraShots(cues: readonly ReviewCue[], durationMs: number): CameraShot[] {
  if (cues.length === 0 || durationMs <= 0) return [];
  const ordered = [...cues].sort((a, b) => a.tMs - b.tMs);
  const shots: CameraShot[] = [];
  const consumedDiffs = new Set<number>();
  let currentViewport: CameraRegion | undefined;
  let lastActionMs = -Infinity;

  for (let i = 0; i < ordered.length; i++) {
    const cue = ordered[i];
    if (!cue) continue;

    if (cue.kind === "viewport") {
      closeOpenViewportShot(shots, clamp(cue.tMs, 0, durationMs));
      currentViewport = cue.region;
      const base = frameViewport(currentViewport);
      if (base.scale > 1.01 && currentViewport) {
        shots.push({
          startMs: clamp(cue.tMs, 0, durationMs),
          endMs: durationMs,
          transform: base,
          kind: "viewport",
        });
      }
      continue;
    }

    if (cue.kind === "navigate") {
      trimForegroundShotsBefore(shots, cue.tMs);
      shots.push({
        startMs: clamp(cue.tMs, 0, durationMs),
        endMs: clamp(cue.tMs + 700, 0, durationMs),
        transform: frameViewport(currentViewport),
        kind: "wide",
      });
      continue;
    }

    if (cue.kind === "click" || cue.kind === "fill") {
      lastActionMs = cue.tMs;
      planActionShot({
        ordered,
        index: i,
        cue,
        shots,
        consumedDiffs,
        viewport: currentViewport,
        durationMs,
      });
      continue;
    }

    if (cue.kind === "diff" && !consumedDiffs.has(i)) {
      appendStandaloneDiffShot(
        shots,
        cue,
        lastActionMs,
        frameViewport(currentViewport),
        currentViewport,
        durationMs,
      );
    }
  }
  return shots;
}

function easeBetween(
  from: CameraTransform,
  to: CameraTransform,
  elapsedMs: number,
): CameraTransform {
  if (elapsedMs >= TRANSITION_MS) return to;
  return lerpTransform(from, to, elapsedMs / TRANSITION_MS);
}

function baseTransformAt(shots: readonly CameraShot[], timeMs: number): CameraTransform {
  let prev = IDENTITY_TRANSFORM;
  let prevEndMs = -Infinity;

  for (const shot of shots) {
    if (shot.kind !== "viewport") continue;
    if (timeMs < shot.startMs) {
      return prevEndMs > -Infinity
        ? easeBetween(prev, IDENTITY_TRANSFORM, timeMs - prevEndMs)
        : prev;
    }
    const from =
      prevEndMs > -Infinity && shot.startMs > prevEndMs
        ? easeBetween(prev, IDENTITY_TRANSFORM, shot.startMs - prevEndMs)
        : prev;
    if (timeMs <= shot.endMs) {
      return easeBetween(from, shot.transform, timeMs - shot.startMs);
    }
    prev = easeBetween(from, shot.transform, shot.endMs - shot.startMs);
    prevEndMs = shot.endMs;
  }

  return prevEndMs > -Infinity
    ? easeBetween(prev, IDENTITY_TRANSFORM, timeMs - prevEndMs)
    : IDENTITY_TRANSFORM;
}

function extractCueSignals(
  cues: readonly ReviewCue[],
  timeMs: number,
  activeRegion: CameraRegion | undefined,
) {
  let activeCue: ReviewCue | undefined;
  let activeTimeMs = -Infinity;
  let keyLabel: string | undefined;
  let keyTimeMs = -Infinity;
  let ripple: CameraRipple | undefined;
  let rippleTimeMs = -Infinity;

  for (let i = 0; i < cues.length; i++) {
    const cue = cues[i];
    if (!cue) continue;
    const delta = timeMs - cue.tMs;
    if (
      cue.kind === "click" &&
      delta >= 0 &&
      delta <= RIPPLE_DURATION_MS &&
      cue.tMs >= rippleTimeMs
    ) {
      const target = cue.region ?? activeRegion;
      if (target) {
        const { cx, cy } = regionCenter(target);
        ripple = { cx, cy, progress: clamp(delta / RIPPLE_DURATION_MS, 0, 1) };
        rippleTimeMs = cue.tMs;
      }
    }
    if (
      cue.kind === "key" &&
      cue.label &&
      delta >= 0 &&
      delta <= KEY_BADGE_DURATION_MS &&
      cue.tMs >= keyTimeMs
    ) {
      keyLabel = cue.label;
      keyTimeMs = cue.tMs;
    }
    if (
      cue.kind !== "diff" &&
      cue.kind !== "viewport" &&
      delta >= -250 &&
      delta <= 1600 &&
      cue.tMs >= activeTimeMs
    ) {
      activeCue = cue;
      activeTimeMs = cue.tMs;
    }
  }
  return { activeCue, keyLabel, ripple };
}

function locateForegroundShots(shots: readonly CameraShot[], timeMs: number) {
  let activeShot: CameraShot | undefined;
  let prevShot: CameraShot | undefined;
  let nextShot: CameraShot | undefined;
  let lastEndedShot: CameraShot | undefined;

  for (const shot of shots) {
    if (shot.kind === "viewport") continue;
    if (activeShot) {
      nextShot = shot;
      break;
    }
    if (timeMs >= shot.startMs && timeMs <= shot.endMs) {
      activeShot = shot;
      prevShot = lastEndedShot;
    } else if (shot.endMs < timeMs) {
      lastEndedShot = shot;
    }
  }
  return { activeShot, prevShot, nextShot };
}

// Single continuous, non-overlapping easing model:
// - Ease-in occurs strictly inside [startMs, startMs + inDur].
// - Ease-out to `base` occurs strictly inside [endMs - outDur, endMs] only when
//   no contiguous next shot begins at `endMs`.
// - Outside active shots the camera rests at `base` (zero post-end snap).
function interpolateShotTransform(
  activeShot: CameraShot | undefined,
  prevShot: CameraShot | undefined,
  nextShot: CameraShot | undefined,
  base: CameraTransform,
  timeMs: number,
): CameraTransform {
  if (!activeShot) return base;
  const span = Math.max(1, activeShot.endMs - activeShot.startMs);
  const half = span / 2;
  const inDur = Math.min(TRANSITION_MS, half);
  const outDur = Math.min(TRANSITION_MS, half);

  const contiguousPrev = prevShot !== undefined && prevShot.endMs === activeShot.startMs;
  const contiguousNext = nextShot !== undefined && nextShot.startMs === activeShot.endMs;

  const elapsed = timeMs - activeShot.startMs;
  if (elapsed < inDur) {
    const from = contiguousPrev ? prevShot.transform : base;
    return lerpTransform(from, activeShot.transform, elapsed / inDur);
  }
  const remaining = activeShot.endMs - timeMs;
  if (!contiguousNext && remaining < outDur) {
    return lerpTransform(activeShot.transform, base, 1 - remaining / outDur);
  }
  return activeShot.transform;
}

export function evaluateCameraAt(
  shots: readonly CameraShot[],
  cues: readonly ReviewCue[],
  timeMs: number,
  options: { focusEnabled: boolean; reducedMotion: boolean },
): CameraEvaluation {
  const { activeShot, prevShot, nextShot } = locateForegroundShots(shots, timeMs);
  const focusRegion = options.focusEnabled ? activeShot?.region : undefined;
  const { activeCue, keyLabel, ripple } = extractCueSignals(cues, timeMs, focusRegion);

  if (!options.focusEnabled) {
    return {
      transform: IDENTITY_TRANSFORM,
      focusRegion: undefined,
      ripple: undefined,
      keyLabel,
      activeCue,
    };
  }
  if (options.reducedMotion) {
    return { transform: IDENTITY_TRANSFORM, focusRegion, ripple, keyLabel, activeCue };
  }

  const base = baseTransformAt(shots, timeMs);
  const transform = interpolateShotTransform(activeShot, prevShot, nextShot, base, timeMs);
  return { transform, focusRegion, ripple, keyLabel, activeCue };
}

export function resolveInitialPlayheadSeconds(
  scenarios: VisualReview["scenarios"],
  focusEnabled: boolean,
): number {
  if (!focusEnabled) return 0;
  const timed = timedScenarios(scenarios);
  if (timed.length === 0) return 0;
  const firstFailed = timed.find((s) => s.status === "failed");
  if (firstFailed) return firstFailed.startedMs / 1000;
  const first = timed[0];
  if (first && first.startedMs > 1000) return first.startedMs / 1000;
  return 0;
}

export function nextPlaybackSpeed(current: ReviewPlaybackSpeed): ReviewPlaybackSpeed {
  const index = REVIEW_PLAYBACK_SPEEDS.indexOf(current);
  return REVIEW_PLAYBACK_SPEEDS[(index + 1) % REVIEW_PLAYBACK_SPEEDS.length] ?? 1;
}

export function readReviewPlayerPrefs(): ReviewPlayerPrefs {
  const defaults: ReviewPlayerPrefs = { focusMode: true, captions: true, speed: 1 };
  if (typeof window === "undefined") return defaults;
  try {
    const raw = window.localStorage.getItem(PREFS_STORAGE_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Partial<ReviewPlayerPrefs>;
    const speed = REVIEW_PLAYBACK_SPEEDS.includes(parsed.speed as ReviewPlaybackSpeed)
      ? (parsed.speed as ReviewPlaybackSpeed)
      : 1;
    return {
      focusMode: typeof parsed.focusMode === "boolean" ? parsed.focusMode : true,
      captions: typeof parsed.captions === "boolean" ? parsed.captions : true,
      speed,
    };
  } catch {
    return defaults;
  }
}

export function writeReviewPlayerPrefs(prefs: ReviewPlayerPrefs): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota / private-browsing failures.
  }
}
