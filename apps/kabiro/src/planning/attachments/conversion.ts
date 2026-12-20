import { fileURLToPath } from "node:url";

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

async function imagePreview(data: Uint8Array) {
  const { createCanvas, loadImage } = await import("@napi-rs/canvas");
  const img = await loadImage(Buffer.from(data)).catch(() => {
    throw new Error("This image could not be decoded.");
  });
  if (!img.width || !img.height || img.width * img.height > 40_000_000)
    throw new Error("This image exceeds the 40 megapixel processing limit.");
  const scale = Math.min(1, 1600 / Math.max(img.width, img.height));
  const canvas = createCanvas(
    Math.max(1, Math.round(img.width * scale)),
    Math.max(1, Math.round(img.height * scale)),
  );
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  return new Uint8Array(await canvas.encode("webp", 82));
}

async function convertPdf(data: Uint8Array, result: ConvertedAttachment) {
  const [{ createCanvas, DOMMatrix, ImageData, Path2D }, { getDocument }] = await Promise.all([
    import("@napi-rs/canvas"),
    import("pdfjs-dist/legacy/build/pdf.mjs"),
  ]);
  Object.assign(globalThis, { DOMMatrix, ImageData, Path2D });
  const pkg = import.meta.resolve("pdfjs-dist/package.json");
  const dir = (rel: string) => fileURLToPath(new URL(rel, pkg));
  const task = getDocument({
    data: new Uint8Array(data),
    useSystemFonts: false,
    disableFontFace: true,
    useWorkerFetch: false,
    stopAtErrors: true,
    maxImageSize: 40_000_000,
    canvasMaxAreaInBytes: 1600 * 1600 * 4,
    standardFontDataUrl: dir("./standard_fonts/"),
    cMapUrl: dir("./cmaps/"),
    wasmUrl: dir("./wasm/"),
  });
  const pdf = await task.promise;
  try {
    if (pdf.numPages > 200)
      throw new Error("This PDF exceeds the 200-page processing limit. Attach a smaller document.");
    let [derivedBytes, textBytes] = [0, Buffer.byteLength(result.text)];
    const parts: string[] = result.text ? [result.text] : [];
    for (let i = 1; i <= pdf.numPages; i++) {
      const page = await pdf.getPage(i);
      const raw = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({
        scale: Math.min(2, 1600 / Math.max(raw.width, raw.height)),
      });
      const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
      await page.render({
        canvas: canvas as unknown as HTMLCanvasElement,
        canvasContext: canvas.getContext("2d") as unknown as CanvasRenderingContext2D,
        viewport,
      }).promise;
      const image = new Uint8Array(await canvas.encode("webp", 82));
      derivedBytes += image.byteLength;
      if (derivedBytes > MAX_DERIVED)
        throw new Error(
          "Rendered pages exceed the 100 MiB processing limit. Attach a smaller PDF.",
        );
      result.previews.push({ name: `Page ${i}`, mediaType: "image/webp", data: image });
      const tc = await page.getTextContent();
      const pageText = `\n\n## Page ${i}\n${tc.items.map((it) => ("str" in it ? it.str + (it.hasEOL ? "\n" : " ") : "")).join("")}`;
      textBytes += Buffer.byteLength(pageText);
      if (textBytes > MAX_TEXT)
        throw new Error("Extracted text exceeds 1 MiB. Attach a smaller document.");
      parts.push(pageText);
      page.cleanup();
    }
    result.text = parts.join("");
  } finally {
    await task.destroy();
  }
}

async function convertDocx(data: Uint8Array, result: ConvertedAttachment) {
  const [{ default: mammoth }, { default: TurndownService }, { gfm }] = await Promise.all([
    import("mammoth"),
    import("turndown"),
    import("turndown-plugin-gfm"),
  ]);
  const md = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced" }).use(gfm);
  const converted = await mammoth.convertToHtml(
    { buffer: Buffer.from(data) },
    {
      externalFileAccess: false,
      convertImage: mammoth.images.imgElement(async (image) => {
        if (!["image/png", "image/jpeg", "image/webp"].includes(image.contentType))
          throw new Error("This DOCX contains an unsupported embedded image. Export it as PDF.");
        const bytes = new Uint8Array(await image.read());
        validateType(bytes, image.contentType);
        const idx = result.previews.length + 1;
        result.previews.push({
          name: `Embedded image ${idx}`,
          mediaType: "image/webp",
          data: await imagePreview(bytes),
        });
        return { src: `attachment-image-${idx}`, alt: `Embedded image ${idx}` };
      }),
    },
  );
  result.text = md.turndown(converted.value);
}

export async function convertAttachment(
  data: Uint8Array,
  mediaType: string,
): Promise<ConvertedAttachment> {
  validateType(data, mediaType);
  const result: ConvertedAttachment = { text: "", previews: [] };
  if (mediaType.startsWith("image/"))
    result.previews.push({
      name: "Image",
      mediaType: "image/webp",
      data: await imagePreview(data),
    });
  else if (mediaType.startsWith("text/")) {
    try {
      result.text = new TextDecoder("utf-8", { fatal: true }).decode(data);
    } catch {
      throw new Error("Text files must contain valid UTF-8.");
    }
  } else if (mediaType === "application/pdf") await convertPdf(data, result);
  else await convertDocx(data, result);
  if (Buffer.byteLength(result.text) > MAX_TEXT)
    throw new Error("Extracted text exceeds 1 MiB. Attach a smaller document.");
  if (result.previews.reduce((s, p) => s + p.data.byteLength, 0) > MAX_DERIVED)
    throw new Error("Image processing exceeds 100 MiB. Attach a smaller document.");
  return result;
}
