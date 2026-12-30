import { describe, expect, test } from "bun:test";
import { deflateRawSync } from "node:zlib";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { attachmentIDs, attachmentMarkdown } from "#domain/conversation";
import {
  attachmentDOCX,
  attachmentPDF,
  scannedAttachmentPDF,
} from "../../../../../test/fixtures/attachment-files";
import { fixtureValue } from "../../../../../test/fixtures/value";
import { markdownHTML } from "../editor/markdown";
import {
  appendAttachmentMarkdown,
  attachmentText,
  parseContentAttachments,
  removeAttachmentMarkdown,
  replaceAttachmentText,
} from "./composer";
import { convertAttachment } from "./conversion";
import {
  chooseMention,
  detectAttachmentFileType,
  formatFileSize,
  mentionEndingAt,
  readableMentions,
  serializeMentions,
} from "./mention-text";
import { createAttachmentRoutes } from "./routes";
import { type createAttachmentStore, processAttachment } from "./store";

const converters = [
  ["in-process", convertAttachment],
  ["isolated worker", processAttachment],
] as const;

async function solidPng(w: number, h: number, color: string) {
  const c = createCanvas(w, h);
  const ctx = c.getContext("2d");
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, w, h);
  return new Uint8Array(await c.encode("png"));
}

async function samplePixel(previewData: Uint8Array, w: number, h: number, x: number, y: number) {
  const c = createCanvas(w, h);
  c.getContext("2d").drawImage(await loadImage(Buffer.from(previewData)), 0, 0);
  return c.getContext("2d").getImageData(x, y, 1, 1).data;
}

describe("attachment conversion and worker isolation", () => {
  test.each([64, 65])("DOCX embedded image count is bounded (%s)", async (count) => {
    const image =
      '<w:p><w:r><w:drawing><wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:blipFill><a:blip xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:embed="rIdImage"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>';
    const pending = processAttachment(
      attachmentDOCX(image.repeat(count), {
        "word/_rels/document.xml.rels": new TextEncoder().encode(
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdImage" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/reference.png"/></Relationships>',
        ),
        "word/media/reference.png": await solidPng(2, 2, "#0055ff"),
      }),
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    );
    if (count > 64) await expect(pending).rejects.toThrow("64 embedded image");
    else expect((await pending).previews).toHaveLength(64);
  });
  test.each(["entries", "total", "document", "truncated", "spoofed-deflate"] as const)(
    "rejects DOCX ZIP resource abuse before conversion: %s",
    async (kind) => {
      let data = attachmentDOCX();
      if (kind === "spoofed-deflate") {
        // Construct a valid ZIP whose Central Directory lies (uncompressed = 1) for a 9 MiB deflate bomb.
        const name = new TextEncoder().encode("word/document.xml");
        const compressed = new Uint8Array(deflateRawSync(new Uint8Array(9 * 1024 * 1024)));
        const local = new Uint8Array(30 + name.length + compressed.length);
        const lv = new DataView(local.buffer);
        lv.setUint32(0, 0x04034b50, true);
        lv.setUint16(4, 20, true);
        lv.setUint16(8, 8, true);
        lv.setUint32(18, compressed.length, true);
        lv.setUint32(22, 1, true);
        lv.setUint16(26, name.length, true);
        local.set(name, 30);
        local.set(compressed, 30 + name.length);
        const cd = new Uint8Array(46 + name.length);
        const cv = new DataView(cd.buffer);
        cv.setUint32(0, 0x02014b50, true);
        cv.setUint16(4, 20, true);
        cv.setUint16(6, 20, true);
        cv.setUint16(10, 8, true);
        cv.setUint32(20, compressed.length, true);
        cv.setUint32(24, 1, true);
        cv.setUint16(28, name.length, true);
        const eocd = new Uint8Array(22);
        const ev = new DataView(eocd.buffer);
        ev.setUint32(0, 0x06054b50, true);
        ev.setUint16(8, 1, true);
        ev.setUint16(10, 1, true);
        ev.setUint32(12, cd.length, true);
        ev.setUint32(16, local.length, true);
        cd.set(name, 46);
        data = new Uint8Array(local.length + cd.length + eocd.length);
        data.set(local, 0);
        data.set(cd, local.length);
        data.set(eocd, local.length + cd.length);
      } else {
        const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
        const end = data.byteLength - 22;
        const central = view.getUint32(end + 16, true);
        if (kind === "entries") {
          view.setUint16(end + 8, 501, true);
          view.setUint16(end + 10, 501, true);
        } else if (kind === "total") view.setUint32(central + 24, 33 * 1024 * 1024, true);
        else if (kind === "document") {
          let offset = central;
          while (offset < end) {
            const length = view.getUint16(offset + 28, true);
            const name = new TextDecoder().decode(data.subarray(offset + 46, offset + 46 + length));
            if (name === "word/document.xml") view.setUint32(offset + 24, 9 * 1024 * 1024, true);
            offset +=
              46 + length + view.getUint16(offset + 30, true) + view.getUint16(offset + 32, true);
          }
        } else if (kind === "truncated") data = data.subarray(0, end);
      }
      await expect(
        convertAttachment(
          data,
          "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        ),
      ).rejects.toThrow("invalid or oversized ZIP");
    },
  );
  test("worker conversion obeys caller cancellation", async () => {
    const controller = new AbortController();
    const pending = processAttachment(
      attachmentPDF("cancel"),
      "application/pdf",
      controller.signal,
    );
    controller.abort(new Error("caller stopped"));
    await expect(pending).rejects.toThrow("caller stopped");
    await expect(
      processAttachment(new Uint8Array(), "text/plain", controller.signal),
    ).rejects.toThrow("caller stopped");
  });
  test.each(converters)("converts digital/scanned PDF and DOCX (%s)", async (_, convert) => {
    const pdf = await convert(attachmentPDF("Reference 7319"), "application/pdf");
    expect([pdf.text.includes("Reference 7319"), pdf.previews.length]).toEqual([true, 1]);

    const scanCanvas = createCanvas(160, 80);
    scanCanvas.getContext("2d").fillStyle = "#0055ff";
    scanCanvas.getContext("2d").fillRect(0, 0, 160, 80);
    const scanned = await convert(
      scannedAttachmentPDF(new Uint8Array(await scanCanvas.encode("jpeg", 90)), 160, 80),
      "application/pdf",
    );
    expect(
      (await samplePixel(fixtureValue(scanned.previews[0], "scan p0").data, 320, 160, 30, 30))[2],
    ).toBeGreaterThan(230);

    const docxType = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    const embedded = await convert(
      attachmentDOCX(
        '<w:p><w:r><w:t>Inspect the blue reference.</w:t></w:r></w:p><w:p><w:r><w:drawing><wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:blipFill><a:blip xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:embed="rIdImage"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>',
        {
          "word/_rels/document.xml.rels": new TextEncoder().encode(
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdImage" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/reference.png"/></Relationships>',
          ),
          "word/media/reference.png": await solidPng(80, 40, "#0055ff"),
        },
      ),
      docxType,
    );
    expect([
      embedded.text.includes("Inspect the blue reference."),
      embedded.previews.length,
    ]).toEqual([true, 1]);
  });

  test("validates types and converts PNG/UTF-8 in isolated worker", async () => {
    const red = await processAttachment(await solidPng(80, 40, "#ff0000"), "image/png");
    expect(
      (await samplePixel(fixtureValue(red.previews[0], "red p0").data, 80, 40, 20, 20))[0],
    ).toBeGreaterThan(240);
    expect(
      (await processAttachment(new TextEncoder().encode("Änderung 7319"), "text/plain")).text,
    ).toBe("Änderung 7319");
    await expect(
      convertAttachment(new TextEncoder().encode("<html>bad</html>"), "image/png"),
    ).rejects.toThrow("file type");
    await expect(convertAttachment(new Uint8Array([0, 1]), "text/plain")).rejects.toThrow();
  });
});

describe("composer, mentions, upload registry, and routes", () => {
  const textarea = () => Object.assign(new EventTarget(), { value: "" }) as HTMLTextAreaElement;

  test("composer helpers split/update attachments and preserve mentions outside code", () => {
    const [id, secondId] = [crypto.randomUUID(), crypto.randomUUID()];
    const imgFile = attachmentMarkdown({ id, name: "Design.png", mediaType: "image/png" });
    const docFile = attachmentMarkdown({
      id: secondId,
      name: "Spec.pdf",
      mediaType: "application/pdf",
    });
    const prose = `Follow this.\n\n\`${imgFile}\`\n\n\`\`\`md\n${imgFile}\n\`\`\``;
    const withOne = appendAttachmentMarkdown(prose, imgFile);
    const withTwo = appendAttachmentMarkdown(withOne, docFile);
    const probe = textarea();
    probe.value = attachmentText(withOne);
    expect([
      probe.value,
      replaceAttachmentText(withOne, probe),
      attachmentIDs(imgFile),
      attachmentText("Unchanged\n\n"),
      appendAttachmentMarkdown("", imgFile),
      appendAttachmentMarkdown(prose, ""),
      removeAttachmentMarkdown(withTwo, id),
    ]).toEqual([
      prose,
      `${prose}\n\n${imgFile}`,
      [id],
      "Unchanged\n\n",
      imgFile,
      prose,
      `${prose}\n\n${docFile}`,
    ]);
    expect(parseContentAttachments(withTwo)).toEqual([
      { id, name: "Design.png", mediaType: "image/png", bytes: 0 },
      { id: secondId, name: "Spec.pdf", mediaType: "application/octet-stream", bytes: 0 },
    ]);

    const [input, tomId, lisaId] = [textarea(), crypto.randomUUID(), crypto.randomUUID()];
    input.value = `Check ${chooseMention({ id: tomId, name: "Tom Dev" }, input)} now.`;
    const serialized = replaceAttachmentText(imgFile, input);
    expect([serialized, markdownHTML(serialized).includes("@Tom Dev")]).toEqual([
      `Check [@Tom Dev](kabiro-person:${tomId}) now.\n\n${imgFile}`,
      true,
    ]);
    const stored = `Ask [@Lisa](kabiro-person:${lisaId}) and \`[@Lisa](kabiro-person:${lisaId})\`.`;
    input.value = attachmentText(stored);
    expect([input.value, replaceAttachmentText(stored, input)]).toEqual([
      `Ask @Lisa and \`[@Lisa](kabiro-person:${lisaId})\`.`,
      stored,
    ]);

    const [t1, t2, twin] = [crypto.randomUUID(), crypto.randomUUID(), textarea()];
    chooseMention({ id: t1, name: "Sam Twin" }, twin);
    chooseMention({ id: t2, name: "Sam Twin" }, twin);
    expect([
      serializeMentions("@Sam Twin and @Sam Twin", twin),
      mentionEndingAt("Hello @Sam Twin", "Hello @Sam Twin".length),
      mentionEndingAt("x@Sam Twin", "x@Sam Twin".length),
      readableMentions("plain"),
    ]).toEqual([
      `[@Sam Twin](kabiro-person:${t1}) and [@Sam Twin](kabiro-person:${t2})`,
      "@Sam Twin".length,
      0,
      "plain",
    ]);
  });

  test("formatting, file type detection, and HTTP routes", async () => {
    expect([
      formatFileSize(512),
      formatFileSize(2048),
      formatFileSize(2 * 1024 * 1024),
      detectAttachmentFileType(new File(["x"], "spec.md")),
      detectAttachmentFileType(new File(["x"], "archive.zip")),
    ]).toEqual(["512 B", "2 KiB", "2 MiB", "text/markdown", undefined]);

    const [id, actor, proj] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
    const routes = createAttachmentRoutes({
      limits: { fileBytes: 3, messageBytes: 8 },
      create: async (
        _u: string,
        meta: unknown,
        body: Uint8Array | (() => Promise<Uint8Array>),
      ) => ({
        id,
        ...(meta as Record<string, unknown>),
        bytes: (typeof body === "function" ? await body() : body).byteLength,
      }),
      read: async () =>
        new Response(new Uint8Array([1, 2, 3]), { headers: { "cache-control": "no-store" } }),
    } as unknown as ReturnType<typeof createAttachmentStore>);
    const orig = fixtureValue(
      await routes(new Request(`https://kabiro.test/api/attachments/${id}`), actor),
      "orig",
    );
    expect(new Uint8Array(await orig.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
    const uploaded = fixtureValue(
      await routes(
        new Request("https://kabiro.test/api/attachments", {
          method: "POST",
          headers: {
            "content-type": "text/plain",
            "x-kabiro-project-id": proj,
            "x-kabiro-file-name": encodeURIComponent("a.txt"),
          },
          body: new Uint8Array([9, 8, 7]),
        }),
        actor,
      ),
      "upload",
    );
    expect(uploaded.status).toBe(201);
    expect(await uploaded.json()).toMatchObject({ id, name: "a.txt", bytes: 3 });
    await expect(
      routes(
        new Request("https://kabiro.test/api/attachments", {
          method: "POST",
          headers: {
            "content-type": "text/plain",
            "x-kabiro-project-id": proj,
            "x-kabiro-file-name": "big.txt",
          },
          body: new Uint8Array([1, 2, 3, 4]),
        }),
        actor,
      ),
    ).rejects.toMatchObject({ status: 409 });
  });
});
