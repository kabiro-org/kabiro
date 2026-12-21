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

const LEAD_IN_MS = 450;
const HOLD_MS = 1800;
const RELAX_MS = 650;
const RIPPLE_MS = 550;
const MIN_ZOOM = 1.25;
const MAX_ZOOM = 2.0;
const MAX_REGION_SPAN = 0.78;

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const smoothstep = (u: number) => {
  const t = clamp(u, 0, 1);
  return t * t * (3 - 2 * t);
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

export function poseForRegion(region: NonNullable<ReviewCue["region"]>): CameraPose {
  const span = Math.max(region.width, region.height);
  if (span >= MAX_REGION_SPAN) return IDENTITY_POSE;
  const scale = clamp(0.65 / Math.max(span, 0.05), MIN_ZOOM, MAX_ZOOM);
  const [cx, cy] = [region.x + region.width / 2, region.y + region.height / 2];
  return clampPose(scale, 0.5 - cx * scale, 0.5 - cy * scale);
}

export const hasFocusCues = (cues: readonly ReviewCue[] | undefined): boolean =>
  Boolean(
    cues?.some((c) => c.region && Math.max(c.region.width, c.region.height) < MAX_REGION_SPAN),
  );

function cuePoseAt(cue: ReviewCue | undefined, tMs: number, reducedMotion: boolean): CameraPose {
  if (!cue?.region) return IDENTITY_POSE;
  const target = poseForRegion(cue.region);
  const dt = tMs - cue.tMs;
  if (dt < -LEAD_IN_MS || dt >= HOLD_MS + RELAX_MS) return IDENTITY_POSE;
  if (dt < 0)
    return reducedMotion
      ? target
      : blendPose(IDENTITY_POSE, target, smoothstep((dt + LEAD_IN_MS) / LEAD_IN_MS));
  if (dt <= HOLD_MS) return target;
  return reducedMotion
    ? IDENTITY_POSE
    : blendPose(target, IDENTITY_POSE, smoothstep((dt - HOLD_MS) / RELAX_MS));
}

export const prepareFocusCues = (cues: readonly ReviewCue[] | undefined): readonly ReviewCue[] =>
  cues
    ? cues
        .filter((c) => Boolean(c.region) || c.kind === "navigate")
        .toSorted((a, b) => a.tMs - b.tMs)
    : [];

function findActiveCues(
  sorted: readonly ReviewCue[],
  tMs: number,
): [ReviewCue | undefined, ReviewCue | undefined] {
  let idx = -1;
  for (let i = 0; i < sorted.length; i++) {
    const c = sorted[i];
    if (c && tMs >= (c.region ? c.tMs - LEAD_IN_MS : c.tMs)) idx = i;
  }
  return idx < 0 ? [undefined, undefined] : [sorted[idx], sorted[idx - 1]];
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
  cues: readonly ReviewCue[] | undefined,
  tMs: number,
  enabled: boolean,
  reducedMotion = false,
  prepared = false,
): FocusCameraFrame {
  if (!enabled || !cues?.length) return { pose: IDENTITY_POSE, ripple: null };
  const [cur, prev] = findActiveCues(prepared ? cues : prepareFocusCues(cues), tMs);
  if (!cur) return { pose: IDENTITY_POSE, ripple: null };
  const dt = tMs - cur.tMs;
  if (!cur.region) {
    if (reducedMotion || dt >= RELAX_MS) return { pose: IDENTITY_POSE, ripple: null };
    const from = cuePoseAt(prev, cur.tMs, false);
    return { pose: blendPose(from, IDENTITY_POSE, smoothstep(dt / RELAX_MS)), ripple: null };
  }
  const target = poseForRegion(cur.region);
  let pose: CameraPose = IDENTITY_POSE;
  if (dt < 0) {
    const from = cuePoseAt(prev, cur.tMs - LEAD_IN_MS, reducedMotion);
    pose = reducedMotion
      ? target
      : blendPose(from, target, smoothstep((dt + LEAD_IN_MS) / LEAD_IN_MS));
  } else if (dt <= HOLD_MS) {
    pose = target;
  } else if (dt < HOLD_MS + RELAX_MS && !reducedMotion) {
    pose = blendPose(target, IDENTITY_POSE, smoothstep((dt - HOLD_MS) / RELAX_MS));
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
