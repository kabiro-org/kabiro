import { createHash } from "node:crypto";
import { z } from "zod";
import { type LearningCase, learningCase } from "#domain/conversation/learning";
import {
  type BlobRef,
  isBlobRef,
  type PrivateObjects,
  readJsonBlob,
  storeJsonBlob,
} from "../../platform/storage/objects";
import { calibrationCases } from "./calibration";

type BlobOptions = { minBytes?: number; objects?: PrivateObjects };

const calibrationInputVersion = createHash("sha256")
  .update(JSON.stringify(calibrationCases))
  .digest("hex")
  .slice(0, 16);

type CalibrationInputMarker = {
  kind: "calibration";
  version: string;
};

type WrappedCaseSnapshot = {
  targets: Array<{ target: LearningCase["targets"][number]["target"] }>;
  data: BlobRef;
};

type WorkReviewInputEntry =
  | { id: string; activity: string; $cases: BlobRef }
  | { id: string; activity: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCalibrationInputMarker(value: unknown): value is CalibrationInputMarker {
  return (
    isRecord(value) &&
    value["kind"] === "calibration" &&
    typeof value["version"] === "string" &&
    value["version"].length > 0
  );
}

export async function storeLearningCaseSnapshot(
  snapshot: LearningCase,
  options?: BlobOptions,
): Promise<LearningCase | WrappedCaseSnapshot> {
  const stored = await storeJsonBlob("learning-cases", snapshot, options);
  if (!isBlobRef(stored)) return snapshot;
  return {
    targets: snapshot.targets.map(({ target }) => ({ target })),
    data: stored,
  };
}

export async function readLearningCaseSnapshot(
  stored: unknown,
  options?: { objects?: PrivateObjects },
): Promise<LearningCase> {
  if (isBlobRef(stored))
    return learningCase.parse(await readJsonBlob<LearningCase>(stored, options));
  if (isRecord(stored) && isBlobRef(stored["data"]))
    return learningCase.parse(await readJsonBlob<LearningCase>(stored["data"], options));
  return learningCase.parse(stored);
}

export function calibrationReviewInputMarker(): CalibrationInputMarker {
  return { kind: "calibration", version: calibrationInputVersion };
}

export async function storeLearningReviewInput(
  kind: "calibration" | "work",
  admittedCases: LearningCase[],
  options?: BlobOptions,
): Promise<CalibrationInputMarker | LearningCase[] | WorkReviewInputEntry[]> {
  if (kind === "calibration") return calibrationReviewInputMarker();
  const stored = await storeJsonBlob("learning-review-inputs", admittedCases, options);
  if (!isBlobRef(stored)) return admittedCases;
  return admittedCases.map((item, index) =>
    index === 0
      ? { id: item.id, activity: item.activity, $cases: stored }
      : { id: item.id, activity: item.activity },
  );
}

export async function readLearningReviewInput(
  stored: unknown,
  options?: { objects?: PrivateObjects },
): Promise<LearningCase[]> {
  if (isCalibrationInputMarker(stored)) return calibrationCases;
  if (isBlobRef(stored))
    return z.array(learningCase).parse(await readJsonBlob<LearningCase[]>(stored, options));
  if (Array.isArray(stored) && stored.length > 0) {
    const first = stored[0];
    if (isRecord(first) && isBlobRef(first["$cases"]))
      return z
        .array(learningCase)
        .parse(await readJsonBlob<LearningCase[]>(first["$cases"], options));
  }
  if (isRecord(stored) && isBlobRef(stored["data"]))
    return z.array(learningCase).parse(await readJsonBlob<LearningCase[]>(stored["data"], options));
  return z.array(learningCase).parse(stored);
}
