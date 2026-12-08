import type { PrivateObjects } from "../../platform/storage/objects";

export {
  createPrivateObjects as createAttachmentObjects,
  objectDigest as attachmentDigest,
} from "../../platform/storage/objects";

export type AttachmentObjects = Pick<PrivateObjects, "put" | "read" | "remove">;
