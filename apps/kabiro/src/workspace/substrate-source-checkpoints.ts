import { CommandError } from "../command-error";
import {
  objectDigest,
  type PrivateObjects,
  type SourceCheckpoint,
  sourceBundle,
  sourceCheckpoint,
  sourceCheckpointChunk,
  sourceCheckpointManifest,
  sourceCheckpointObjectKey,
  sourceCheckpointObjects,
} from "../storage/objects";

export {
  type SourceCheckpoint,
  sourceBundle,
  sourceCheckpoint,
  sourceCheckpointObjectKey as objectKey,
  sourceCheckpointObjects,
};

export function checkedBundle(data: Uint8Array, saved: SourceCheckpoint, index: number) {
  const item = sourceCheckpointChunk(saved, index);
  if (data.byteLength !== item.bytes || objectDigest(data) !== item.sha256)
    throw new CommandError(
      "unavailable",
      "Confirmed Source chunk is missing or corrupt. Old data was retained.",
    );
  return data;
}

export async function verifiedManifest(objects: PrivateObjects, saved: SourceCheckpoint) {
  const item = sourceCheckpointManifest(saved);
  const bytes = await objects.read(item.key);
  if (bytes.byteLength !== item.bytes || objectDigest(bytes) !== item.sha256)
    throw new CommandError(
      "unavailable",
      "Confirmed Source manifest is missing or corrupt; old data retained",
    );
}
