import { inflateRawSync } from "node:zlib";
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

async function imagePreview(data: Uint8Array, signal?: AbortSignal) {
  return new Uint8Array(await runDocConvert("image", data, [], signal));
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

const invalidDocxZip = () => new Error("This DOCX has an invalid or oversized ZIP archive.");

function measureDocxZipEntry(
  data: Uint8Array,
  view: DataView,
  offset: number,
  end: number,
  entryCap: number,
): number {
  const method = view.getUint16(offset + 10, true);
  const compressedBytes = view.getUint32(offset + 20, true);
  const declaredBytes = view.getUint32(offset + 24, true);
  const localOffset = view.getUint32(offset + 42, true);
  if (declaredBytes > entryCap || localOffset + 30 > end) throw invalidDocxZip();
  if (view.getUint32(localOffset, true) !== 0x04034b50) throw invalidDocxZip();
  const dataStart =
    localOffset +
    30 +
    view.getUint16(localOffset + 26, true) +
    view.getUint16(localOffset + 28, true);
  const dataEnd = dataStart + compressedBytes;
  if (dataEnd > end) throw invalidDocxZip();
  let actualBytes: number;
  if (method === 0) {
    actualBytes = compressedBytes;
  } else if (method === 8) {
    try {
      actualBytes = inflateRawSync(data.subarray(dataStart, dataEnd), {
        maxOutputLength: entryCap,
      }).byteLength;
    } catch {
      throw invalidDocxZip();
    }
  } else {
    throw invalidDocxZip();
  }
  if (actualBytes !== declaredBytes || actualBytes > entryCap) throw invalidDocxZip();
  return actualBytes;
}

function validateDocxZip(data: Uint8Array) {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let end = data.byteLength - 22;
  for (; end >= Math.max(0, data.byteLength - 65_557); end--)
    if (
      view.getUint32(end, true) === 0x06054b50 &&
      end + 22 + view.getUint16(end + 20, true) === data.byteLength
    )
      break;
  if (end < 0 || end < data.byteLength - 65_557) throw invalidDocxZip();
  const count = view.getUint16(end + 10, true);
  const size = view.getUint32(end + 12, true);
  let offset = view.getUint32(end + 16, true);
  if (
    view.getUint16(end + 4, true) ||
    view.getUint16(end + 6, true) ||
    view.getUint16(end + 8, true) !== count ||
    count > 500 ||
    offset + size !== end
  )
    throw invalidDocxZip();
  let total = 0;
  let documents = 0;
  const maxTotal = 32 * 1024 * 1024;
  const maxDocument = 8 * 1024 * 1024;
  for (let i = 0; i < count; i++) {
    if (offset + 46 > end || view.getUint32(offset, true) !== 0x02014b50) throw invalidDocxZip();
    const nameBytes = view.getUint16(offset + 28, true);
    const next =
      offset +
      46 +
      nameBytes +
      view.getUint16(offset + 30, true) +
      view.getUint16(offset + 32, true);
    if (next > end || view.getUint16(offset + 34, true) || view.getUint16(offset + 8, true) & 1)
      throw invalidDocxZip();
    const name = new TextDecoder().decode(data.subarray(offset + 46, offset + 46 + nameBytes));
    const entryCap = Math.min(
      maxTotal - total,
      name === "word/document.xml" ? maxDocument : maxTotal,
    );
    total += measureDocxZipEntry(data, view, offset, end, entryCap);
    if (name === "word/document.xml") documents++;
    offset = next;
  }
  if (offset !== end || documents !== 1) throw invalidDocxZip();
}

async function convertDocx(data: Uint8Array, result: ConvertedAttachment, signal?: AbortSignal) {
  validateDocxZip(data);
  const [{ default: mammoth }, { default: TurndownService }, { gfm }] = await Promise.all([
    import("mammoth"),
    import("turndown"),
    import("turndown-plugin-gfm"),
  ]);
  const md = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced" }).use(gfm);
  let imageCount = 0;
  let derivedBytes = 0;
  let imageError: unknown;
  const converted = await mammoth.convertToHtml(
    { buffer: Buffer.from(data) },
    {
      externalFileAccess: false,
      convertImage: mammoth.images.imgElement(async (image) => {
        try {
          const idx = ++imageCount;
          if (idx > 64)
            throw new Error("This DOCX exceeds the 64 embedded image processing limit.");
          if (!["image/png", "image/jpeg", "image/webp"].includes(image.contentType))
            throw new Error("This DOCX contains an unsupported embedded image. Export it as PDF.");
          const bytes = new Uint8Array(await image.read());
          validateType(bytes, image.contentType);
          const preview = await imagePreview(bytes, signal);
          derivedBytes += preview.byteLength;
          if (derivedBytes > MAX_DERIVED)
            throw new Error("Image processing exceeds 100 MiB. Attach a smaller document.");
          result.previews.push({
            name: `Embedded image ${idx}`,
            mediaType: "image/webp",
            data: preview,
          });
          return { src: `attachment-image-${idx}`, alt: `Embedded image ${idx}` };
        } catch (cause) {
          // Mammoth turns image callback errors into warnings; resource limits must still abort.
          imageError ??= cause;
          throw cause;
        }
      }),
    },
  );
  if (imageError) throw imageError;
  result.text = md.turndown(converted.value);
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
      data: await imagePreview(data, signal),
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

// The same compiled application artifact supplies the killable DOCX subprocess;
// local development executes this module directly. Neither path starts a server.
export async function runDocxCLI() {
  try {
    const parts: Uint8Array[] = [];
    let bytes = 0;
    for await (const chunk of Bun.stdin.stream()) {
      bytes += chunk.byteLength;
      if (bytes > 100 * 1024 * 1024) throw new Error("File processing input exceeds 100 MiB.");
      parts.push(chunk);
    }
    const result: ConvertedAttachment = { text: "", previews: [] };
    await convertDocx(Buffer.concat(parts, bytes), result);
    if (Buffer.byteLength(result.text) > MAX_TEXT)
      throw new Error("Extracted text exceeds 1 MiB. Attach a smaller document.");
    await Bun.write(
      Bun.stdout,
      JSON.stringify({
        text: result.text,
        previews: result.previews.map((p) => ({
          ...p,
          data: Buffer.from(p.data).toString("base64"),
        })),
      }),
    );
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : "";
    console.error(
      /^(?:This (?:image|DOCX)|Extracted text|Image processing|File processing)/.test(message)
        ? message.slice(0, 500)
        : "File processing failed. Check the document and try again.",
    );
    process.exitCode = 1;
  }
}

if (import.meta.main && process.argv.includes("--convert-docx")) await runDocxCLI();
