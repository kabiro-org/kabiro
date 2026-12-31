import { runDocConvert } from "./doc-convert";

export type ConvertedAttachment = {
  text: string;
  previews: { name: string; mediaType: "image/webp" | "image/jpeg"; data: Uint8Array }[];
};

const MAX_DERIVED = 100 * 1024 * 1024;
const MAX_TEXT = 1024 * 1024;

function validateType(data: Uint8Array, mediaType: string) {
  const f = Buffer.from(data.subarray(0, 16));
  const ok =
    mediaType === "image/png"
      ? f.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
      : mediaType === "image/jpeg"
        ? f[0] === 255 && f[1] === 216 && f[2] === 255
        : mediaType === "image/webp"
          ? f.toString("ascii", 0, 4) === "RIFF" && f.toString("ascii", 8, 12) === "WEBP"
          : mediaType === "application/pdf"
            ? f.toString("ascii", 0, 5) === "%PDF-"
            : mediaType.endsWith("wordprocessingml.document")
              ? f[0] === 80 && f[1] === 75 && f[2] === 3 && f[3] === 4
              : !data.includes(0);
  if (!ok) throw new Error("The file content does not match its supported file type.");
}

async function convertDocument(
  kind: "pdf" | "docx",
  data: Uint8Array,
  result: ConvertedAttachment,
  signal?: AbortSignal,
) {
  const converted = JSON.parse((await runDocConvert(kind, data, [], signal)).toString()) as {
    text: string;
    previews: { name: string; mediaType: "image/webp"; data: string }[];
  };
  result.text = converted.text;
  result.previews = converted.previews.map((p) => ({ ...p, data: Buffer.from(p.data, "base64") }));
}

export async function convertAttachment(
  data: Uint8Array,
  mediaType: string,
  signal?: AbortSignal,
): Promise<ConvertedAttachment> {
  signal?.throwIfAborted();
  validateType(data, mediaType);
  const result: ConvertedAttachment = { text: "", previews: [] };
  if (mediaType.startsWith("image/"))
    result.previews.push({
      name: "Image",
      mediaType: "image/webp",
      data: new Uint8Array(await runDocConvert("image", data, [], signal)),
    });
  else if (mediaType.startsWith("text/")) {
    try {
      result.text = new TextDecoder("utf-8", { fatal: true }).decode(data);
    } catch {
      throw new Error("Text files must contain valid UTF-8.");
    }
  } else if (mediaType === "application/pdf") await convertDocument("pdf", data, result, signal);
  else await convertDocument("docx", data, result, signal);
  signal?.throwIfAborted();
  if (Buffer.byteLength(result.text) > MAX_TEXT)
    throw new Error("Extracted text exceeds 1 MiB. Attach a smaller document.");
  if (result.previews.reduce((s, p) => s + p.data.byteLength, 0) > MAX_DERIVED)
    throw new Error("Image processing exceeds 100 MiB. Attach a smaller document.");
  return result;
}
