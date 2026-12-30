import type { ReviewCue } from "#domain/review";

type CameraPose = {
  readonly scale: number;
  readonly tx: number;
  readonly ty: number;
};

type FocusRipple = {
  readonly x: number;
  readonly y: number;
  readonly progress: number;
};

type FocusCameraFrame = {
  readonly pose: CameraPose;
  readonly ripple: FocusRipple | null;
};

export const IDENTITY_POSE: CameraPose = { scale: 1, tx: 0, ty: 0 };

const LEAD_IN_MS = 420;
const HOLD_MS = 1700;
const RELAX_MS = 680;
const RIPPLE_MS = 550;
const MIN_ZOOM = 1.25;
const MAX_ZOOM = 1.65;
const MAX_REGION_SPAN = 0.78;

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const easeOutQuint = (u: number) => {
  const inv = 1 - clamp(u, 0, 1);
  return 1 - inv * inv * inv * inv * inv;
};
const easeInOutCubic = (u: number) => {
  const t = clamp(u, 0, 1);
  return t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2;
};

const clampPose = (scale: number, tx: number, ty: number): CameraPose => {
  const s = Math.max(1, scale);
  return { scale: s, tx: clamp(tx, 1 - s, 0), ty: clamp(ty, 1 - s, 0) };
};

const blendPose = (from: CameraPose, to: CameraPose, u: number): CameraPose => {
  const t = clamp(u, 0, 1);
  return clampPose(
    from.scale + (to.scale - from.scale) * t,
    from.tx + (to.tx - from.tx) * t,
    from.ty + (to.ty - from.ty) * t,
  );
};

export function prepareFocusCues(cues: readonly ReviewCue[] | undefined): readonly ReviewCue[] {
  if (!cues?.length) return [];
  return cues
    .filter((c) => Boolean(c.region) || c.kind === "navigate")
    .toSorted((a, b) => a.tMs - b.tMs);
}

function poseForRegion(region: NonNullable<ReviewCue["region"]>): CameraPose {
  const span = Math.max(region.width, region.height);
  if (span >= MAX_REGION_SPAN) return IDENTITY_POSE;
  const scale = clamp(0.62 / Math.max(span, 0.05), MIN_ZOOM, MAX_ZOOM);
  const [cx, cy] = [region.x + region.width / 2, region.y + region.height / 2];
  return clampPose(scale, 0.5 - cx * scale, 0.5 - cy * scale);
}

export const hasFocusCues = (sortedCues: readonly ReviewCue[] | undefined): boolean =>
  Boolean(
    sortedCues?.some(
      (c) => c.region && Math.max(c.region.width, c.region.height) < MAX_REGION_SPAN,
    ),
  );

function singleCuePoseAt(
  cue: ReviewCue | undefined,
  tMs: number,
  reducedMotion: boolean,
): CameraPose {
  if (!cue?.region) return IDENTITY_POSE;
  const target = poseForRegion(cue.region);
  const dt = tMs - cue.tMs;
  if (dt < -LEAD_IN_MS || dt >= HOLD_MS + RELAX_MS) return IDENTITY_POSE;
  if (dt < 0)
    return reducedMotion
      ? target
      : blendPose(IDENTITY_POSE, target, easeOutQuint((dt + LEAD_IN_MS) / LEAD_IN_MS));
  if (dt <= HOLD_MS) return target;
  return reducedMotion
    ? IDENTITY_POSE
    : blendPose(target, IDENTITY_POSE, easeInOutCubic((dt - HOLD_MS) / RELAX_MS));
}

function poseAtIndex(
  sortedCues: readonly ReviewCue[],
  idx: number,
  tMs: number,
  reducedMotion: boolean,
): CameraPose {
  const cue = idx >= 0 ? sortedCues[idx] : undefined;
  if (!cue) return IDENTITY_POSE;
  if (!cue.region) {
    const dt = tMs - cue.tMs;
    if (reducedMotion || dt < 0 || dt >= RELAX_MS) return IDENTITY_POSE;
    const from = singleCuePoseAt(idx > 0 ? sortedCues[idx - 1] : undefined, cue.tMs, false);
    return blendPose(from, IDENTITY_POSE, easeInOutCubic(dt / RELAX_MS));
  }
  return singleCuePoseAt(cue, tMs, reducedMotion);
}

function clickRipple(cur: ReviewCue, dt: number, reducedMotion: boolean): FocusRipple | null {
  if (reducedMotion || cur.kind !== "click" || !cur.region || dt < 0 || dt > RIPPLE_MS) return null;
  return {
    x: cur.region.x + cur.region.width / 2,
    y: cur.region.y + cur.region.height / 2,
    progress: dt / RIPPLE_MS,
  };
}

export function evaluateFocusCamera(
  sortedCues: readonly ReviewCue[] | undefined,
  tMs: number,
  enabled: boolean,
  reducedMotion = false,
): FocusCameraFrame {
  if (!enabled || !sortedCues?.length) return { pose: IDENTITY_POSE, ripple: null };
  let idx = -1;
  for (let i = 0; i < sortedCues.length; i++) {
    const c = sortedCues[i];
    if (c && tMs >= (c.region ? c.tMs - LEAD_IN_MS : c.tMs)) idx = i;
  }
  if (idx < 0) return { pose: IDENTITY_POSE, ripple: null };
  const cur = sortedCues[idx];
  if (!cur) return { pose: IDENTITY_POSE, ripple: null };
  const dt = tMs - cur.tMs;
  if (!cur.region) {
    return { pose: poseAtIndex(sortedCues, idx, tMs, reducedMotion), ripple: null };
  }
  const target = poseForRegion(cur.region);
  let pose: CameraPose = IDENTITY_POSE;
  if (dt < 0) {
    const from = poseAtIndex(sortedCues, idx - 1, cur.tMs - LEAD_IN_MS, reducedMotion);
    pose = reducedMotion
      ? target
      : blendPose(from, target, easeOutQuint((dt + LEAD_IN_MS) / LEAD_IN_MS));
  } else if (dt <= HOLD_MS) {
    pose = target;
  } else if (dt < HOLD_MS + RELAX_MS && !reducedMotion) {
    pose = blendPose(target, IDENTITY_POSE, easeInOutCubic((dt - HOLD_MS) / RELAX_MS));
  }
  return { pose, ripple: clickRipple(cur, dt, reducedMotion) };
}

export const projectFocusPoint = (pose: CameraPose, x: number, y: number) => ({
  x: pose.tx + x * pose.scale,
  y: pose.ty + y * pose.scale,
});

export const unprojectFocusPoint = (pose: CameraPose, sx: number, sy: number) => ({
  x: clamp((sx - pose.tx) / pose.scale, 0, 0.999),
  y: clamp((sy - pose.ty) / pose.scale, 0, 0.999),
});

export const focusTransformStyle = (pose: CameraPose): string =>
  pose.scale <= 1.0005
    ? "none"
    : `translate(${(pose.tx * 100).toFixed(3)}%, ${(pose.ty * 100).toFixed(3)}%) scale(${pose.scale.toFixed(4)})`;
