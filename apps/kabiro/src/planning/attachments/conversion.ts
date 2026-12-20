import { fileURLToPath } from "node:url";

export type ConvertedAttachment = {
  text: string;
  previews: { name: string; mediaType: "image/webp" | "image/jpeg"; data: Uint8Array }[];
};

const maximumDerivedBytes = 100 * 1024 * 1024;
const maximumTextBytes = 1024 * 1024;

function validateAttachmentType(data: Uint8Array, mediaType: string) {
  const first = Buffer.from(data.subarray(0, 16));
  const valid =
    mediaType === "image/png"
      ? first.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
      : mediaType === "image/jpeg"
        ? first[0] === 255 && first[1] === 216 && first[2] === 255
        : mediaType === "image/webp"
          ? first.toString("ascii", 0, 4) === "RIFF" && first.toString("ascii", 8, 12) === "WEBP"
          : mediaType === "application/pdf"
            ? first.toString("ascii", 0, 5) === "%PDF-"
            : mediaType.endsWith("wordprocessingml.document")
              ? first[0] === 80 && first[1] === 75 && first[2] === 3 && first[3] === 4
              : !data.includes(0);
  if (!valid) throw new Error("The file content does not match its supported file type.");
}

async function imagePreview(data: Uint8Array) {
  const { createCanvas, loadImage } = await import("@napi-rs/canvas");
  const image = await loadImage(Buffer.from(data)).catch(() => {
    throw new Error("This image could not be decoded.");
  });
  if (!image.width || !image.height || image.width * image.height > 40_000_000)
    throw new Error("This image exceeds the 40 megapixel processing limit.");
  const scale = Math.min(1, 1600 / Math.max(image.width, image.height));
  const canvas = createCanvas(
    Math.max(1, Math.round(image.width * scale)),
    Math.max(1, Math.round(image.height * scale)),
  );
  const context = canvas.getContext("2d");
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  return new Uint8Array(await canvas.encode("webp", 82));
}

async function convertPdfAttachment(data: Uint8Array, result: ConvertedAttachment) {
  // PDF scripting and external resource fetching are not enabled. Render scanned
  // pages as well as digital pages; text extraction alone is not visual context.
  const [{ createCanvas, DOMMatrix, ImageData, Path2D }, { getDocument }] = await Promise.all([
    import("@napi-rs/canvas"),
    import("pdfjs-dist/legacy/build/pdf.mjs"),
  ]);
  Object.assign(globalThis, { DOMMatrix, ImageData, Path2D });
  const pkg = import.meta.resolve("pdfjs-dist/package.json");
  const pdfDir = (rel: string) => fileURLToPath(new URL(rel, pkg));
  const task = getDocument({
    data: new Uint8Array(data),
    useSystemFonts: false,
    disableFontFace: true,
    useWorkerFetch: false,
    stopAtErrors: true,
    maxImageSize: 40_000_000,
    canvasMaxAreaInBytes: 1600 * 1600 * 4,
    standardFontDataUrl: pdfDir("./standard_fonts/"),
    cMapUrl: pdfDir("./cmaps/"),
    wasmUrl: pdfDir("./wasm/"),
  });
  const pdf = await task.promise;
  try {
    if (pdf.numPages > 200)
      throw new Error("This PDF exceeds the 200-page processing limit. Attach a smaller document.");
    let [derivedBytes, textBytes] = [0, Buffer.byteLength(result.text)];
    const textParts: string[] = result.text ? [result.text] : [];
    for (let index = 1; index <= pdf.numPages; index++) {
      const page = await pdf.getPage(index);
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
      if (derivedBytes > maximumDerivedBytes)
        throw new Error(
          "Rendered pages exceed the 100 MiB processing limit. Attach a smaller PDF.",
        );
      result.previews.push({ name: `Page ${index}`, mediaType: "image/webp", data: image });
      const text = await page.getTextContent();
      const pageText = `\n\n## Page ${index}\n${text.items.map((item) => ("str" in item ? item.str + (item.hasEOL ? "\n" : " ") : "")).join("")}`;
      textBytes += Buffer.byteLength(pageText);
      if (textBytes > maximumTextBytes)
        throw new Error("Extracted text exceeds 1 MiB. Attach a smaller document.");
      textParts.push(pageText);
      page.cleanup();
    }
    result.text = textParts.join("");
  } finally {
    await task.destroy();
  }
}

async function convertDocxAttachment(data: Uint8Array, result: ConvertedAttachment) {
  const [{ default: mammoth }, { default: TurndownService }, { gfm }] = await Promise.all([
    import("mammoth"),
    import("turndown"),
    import("turndown-plugin-gfm"),
  ]);
  const markdown = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced" }).use(gfm);
  const converted = await mammoth.convertToHtml(
    { buffer: Buffer.from(data) },
    {
      externalFileAccess: false,
      convertImage: mammoth.images.imgElement(async (image) => {
        if (!["image/png", "image/jpeg", "image/webp"].includes(image.contentType))
          throw new Error("This DOCX contains an unsupported embedded image. Export it as PDF.");
        const bytes = new Uint8Array(await image.read());
        validateAttachmentType(bytes, image.contentType);
        const index = result.previews.length + 1;
        result.previews.push({
          name: `Embedded image ${index}`,
          mediaType: "image/webp",
          data: await imagePreview(bytes),
        });
        return { src: `attachment-image-${index}`, alt: `Embedded image ${index}` };
      }),
    },
  );
  result.text = markdown.turndown(converted.value);
}

export async function convertAttachment(
  data: Uint8Array,
  mediaType: string,
): Promise<ConvertedAttachment> {
  validateAttachmentType(data, mediaType);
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
  } else if (mediaType === "application/pdf") await convertPdfAttachment(data, result);
  else await convertDocxAttachment(data, result);
  if (Buffer.byteLength(result.text) > maximumTextBytes)
    throw new Error("Extracted text exceeds 1 MiB. Attach a smaller document.");
  if (result.previews.reduce((sum, p) => sum + p.data.byteLength, 0) > maximumDerivedBytes)
    throw new Error("Image processing exceeds 100 MiB. Attach a smaller document.");
  return result;
}
