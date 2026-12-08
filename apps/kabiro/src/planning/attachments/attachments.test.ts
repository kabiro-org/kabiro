import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { strToU8 } from "fflate";
import {
  attachmentIDs,
  attachmentMarkdown,
  attachmentToolCatalogue,
} from "#domain/conversation/attachments";
import {
  attachmentDOCX,
  attachmentPDF,
  scannedAttachmentPDF,
} from "../../../../../test/fixtures/attachment-files";
import { fixtureValue } from "../../../../../test/fixtures/value";
import { createBuildBrowserEndpoint } from "../../agents/agent/browser-endpoint";
import { markdownHTML } from "../editor/client";
import {
  attachmentText,
  readAttachmentContent,
  restoreAttachmentContent,
  splitAttachmentContent,
} from "./composer";
import { convertAttachment, validateAttachmentType } from "./conversion";
import {
  chooseMention,
  mentionEndingAt,
  readableMentions,
  serializeMentions,
} from "./mention-text";
import { processAttachment } from "./process";
import { createAttachmentRoutes } from "./routes";
import type { createAttachmentStore } from "./store";
import {
  createUploadDraftRegistry,
  detectAttachmentFileType,
  draftError,
  draftRetryFiles,
  draftStatus,
  formatFileSize,
  formatPrivacyNotice,
  formatSelectionSummary,
  formatSizeRestrictions,
  isDraftBusy,
} from "./upload-state";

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
  test.each(converters)(
    "converts digital/scanned PDF and DOCX with tables/embedded images (%s)",
    async (_, convert) => {
      const pdf = await convert(attachmentPDF("Reference 7319"), "application/pdf");
      expect(pdf.text).toContain("Reference 7319");
      expect(pdf.previews).toHaveLength(1);
      const pdfImg = await loadImage(Buffer.from(fixtureValue(pdf.previews[0], "pdf p0").data));
      expect(pdfImg.width).toBeGreaterThan(100);
      expect(pdfImg.height).toBeGreaterThan(50);

      const scanCanvas = createCanvas(160, 80);
      scanCanvas.getContext("2d").fillStyle = "#0055ff";
      scanCanvas.getContext("2d").fillRect(0, 0, 160, 80);
      const scanned = await convert(
        scannedAttachmentPDF(new Uint8Array(await scanCanvas.encode("jpeg", 90)), 160, 80),
        "application/pdf",
      );
      expect(scanned.previews).toHaveLength(1);
      expect(scanned.text).not.toContain("0055ff");
      expect(
        (await samplePixel(fixtureValue(scanned.previews[0], "scan p0").data, 320, 160, 30, 30))[2],
      ).toBeGreaterThan(230);

      const docxType = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
      const docx = await convert(
        attachmentDOCX(
          "<w:p><w:r><w:t>Reference requirement 7319</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>Owner</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Scope</w:t></w:r></w:p></w:tc></w:tr></w:tbl>",
        ),
        docxType,
      );
      for (const token of ["Reference requirement 7319", "Owner", "Scope"])
        expect(docx.text).toContain(token);
      await expect(convert(attachmentDOCX("<w:pict/>"), docxType)).rejects.toThrow("PDF");

      const embedded = await convert(
        attachmentDOCX(
          '<w:p><w:r><w:t>Inspect the blue reference.</w:t></w:r></w:p><w:p><w:r><w:drawing><wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:blipFill><a:blip xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:embed="rIdImage"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>',
          {
            "word/_rels/document.xml.rels": strToU8(
              '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdImage" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/reference.png"/></Relationships>',
            ),
            "word/media/reference.png": await solidPng(80, 40, "#0055ff"),
          },
        ),
        docxType,
      );
      expect(embedded.text).toContain("Inspect the blue reference.");
      expect(embedded.text).toContain("Embedded image 1");
      expect(embedded.previews).toHaveLength(1);
      expect(
        (await samplePixel(fixtureValue(embedded.previews[0], "emb p0").data, 80, 40, 30, 20))[2],
      ).toBeGreaterThan(230);
    },
  );

  test("validates types/dimensions, converts PNG/UTF-8 in worker, isolates env/preloads, and keeps store bundle free of conversion libs", async () => {
    const red = await processAttachment(await solidPng(80, 40, "#ff0000"), "image/png");
    expect(
      (await samplePixel(fixtureValue(red.previews[0], "red p0").data, 80, 40, 20, 20))[0],
    ).toBeGreaterThan(240);
    expect((await processAttachment(strToU8("Änderung 7319"), "text/plain")).text).toBe(
      "Änderung 7319",
    );

    expect(() => validateAttachmentType(strToU8("<html>not an image</html>"), "image/png")).toThrow(
      "file type",
    );
    expect(() => validateAttachmentType(new Uint8Array([0, 1]), "text/plain")).toThrow();
    const giantPng = new Uint8Array(24);
    giantPng.set([137, 80, 78, 71, 13, 10, 26, 10]);
    const dv = new DataView(giantPng.buffer);
    dv.setUint32(16, 100000);
    dv.setUint32(20, 100000);
    await expect(convertAttachment(giantPng, "image/png")).rejects.toThrow("megapixel");

    const built = await Bun.build({
      entrypoints: [new URL("./store.ts", import.meta.url).pathname],
      target: "bun",
      packages: "external",
    });
    expect(built.success).toBe(true);
    const code = await fixtureValue(built.outputs[0], "bundle output").text();
    expect(
      new Bun.Transpiler({ loader: "js" })
        .scanImports(code)
        .filter(({ path }) =>
          ["@napi-rs/canvas", "mammoth", "turndown", "pdfjs-dist"].some(
            (name) => path === name || path.startsWith(`${name}/`),
          ),
        ),
    ).toEqual([]);

    const dir = await mkdtemp(join(tmpdir(), "kabiro-conversion-isolation-"));
    let child: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const preload = join(dir, "preload.mjs");
      const runner = join(dir, "runner.mjs");
      await writeFile(preload, "globalThis.kabiroConversionPreloaded = true;");
      await writeFile(
        runner,
        `
        import assert from "node:assert/strict";
        import { processAttachment } from ${JSON.stringify(new URL("./process.ts", import.meta.url).href)};
        assert.equal(globalThis.kabiroConversionPreloaded, true);
        assert.equal(process.env.KABIRO_CONVERSION_TEST_CREDENTIAL, "owned-test-credential");
        const probe = URL.createObjectURL(new Blob([\`
          self.onmessage = () => self.postMessage({
            result: {
              text: JSON.stringify({
                credential: process.env.KABIRO_CONVERSION_TEST_CREDENTIAL ?? null,
                preloaded: globalThis.kabiroConversionPreloaded ?? false,
              }),
              previews: [],
            },
          });
        \`], { type: "text/javascript" }));
        const OriginalWorker = globalThis.Worker;
        const control = new OriginalWorker(probe, {
          env: { KABIRO_CONVERSION_TEST_CREDENTIAL: "owned-test-credential" },
          preload: [${JSON.stringify(preload)}],
        });
        try {
          await new Promise((resolve, reject) => {
            control.onerror = reject;
            control.onmessage = (e) => {
              try {
                assert.deepEqual(JSON.parse(e.data.result.text), { credential: "owned-test-credential", preloaded: true });
                resolve();
              } catch (err) { reject(err); }
            };
            control.postMessage({});
          });
        } finally { control.terminate(); }
        let options;
        globalThis.Worker = new Proxy(OriginalWorker, {
          construct(target, args) {
            assert.equal(args[0], ${JSON.stringify(new URL("./conversion-worker.ts", import.meta.url).href)});
            options = args[1];
            return Reflect.construct(target, [probe, options]);
          },
        });
        try {
          const res = await processAttachment(new TextEncoder().encode("context"), "text/plain");
          assert.deepEqual(JSON.parse(res.text), { credential: null, preloaded: false });
          assert.deepEqual(options.env, {});
          assert.deepEqual(options.preload, []);
        } finally {
          globalThis.Worker = OriginalWorker;
          URL.revokeObjectURL(probe);
        }
        `,
      );
      child = Bun.spawn([process.execPath, "--no-env-file", "--preload", preload, runner], {
        env: { KABIRO_CONVERSION_TEST_CREDENTIAL: "owned-test-credential" },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      timer = setTimeout(() => child?.kill(), 5_000);
      const [exit, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      expect(stderr).toBe("");
      expect(exit).toBe(0);
    } finally {
      if (timer) clearTimeout(timer);
      child?.kill();
      await child?.exited;
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("composer, mentions, upload state, routes, and MCP endpoint", () => {
  const textarea = () => Object.assign(new EventTarget(), { value: "" }) as HTMLTextAreaElement;

  test("composer splits/restores attachment markdown while preserving code, links, and whitespace", () => {
    const id = crypto.randomUUID();
    const imgFile = attachmentMarkdown({ id, name: "Design.png", mediaType: "image/png" });
    const prose = `Please follow this.\n\n\`${imgFile}\`\n\n\`\`${imgFile}\`\`\n\n\`\`\`md\n${imgFile}\n\`\`\``;
    const draft = splitAttachmentContent(`${prose}\n\n${imgFile}`);
    expect(draft).toEqual({ text: prose, files: [imgFile] });
    expect(attachmentIDs(draft.files.join("\n"))).toEqual([id]);
    expect(splitAttachmentContent("Unchanged prose\n\n").text).toBe("Unchanged prose\n\n");

    const namedFile = attachmentMarkdown({
      id: crypto.randomUUID(),
      name: "Brief (final) [team].pdf",
      mediaType: "application/pdf",
      bytes: 1234,
    });
    expect(
      splitAttachmentContent(`See [the brief](https://example.test).\n\n${namedFile}`),
    ).toEqual({
      text: "See [the brief](https://example.test).",
      files: [namedFile],
    });

    const input = textarea();
    const pdfFile = attachmentMarkdown({
      id: crypto.randomUUID(),
      name: "Brief.pdf",
      mediaType: "application/pdf",
    });
    restoreAttachmentContent(input, `Keep this context.\n\n${pdfFile}`);
    restoreAttachmentContent(input, readAttachmentContent(input));
    expect(input.value).toBe("Keep this context.");
    input.value = "Keep the revised context.";
    expect(readAttachmentContent(input)).toBe(`Keep the revised context.\n\n${pdfFile}`);
    restoreAttachmentContent(input, pdfFile);
    expect(input.value).toBe("");
    expect(readAttachmentContent(input)).toBe(pdfFile);
    restoreAttachmentContent(input, "");
    expect(readAttachmentContent(input)).toBe("");

    const pair = [
      pdfFile,
      attachmentMarkdown({
        id: crypto.randomUUID(),
        name: "Reference.png",
        mediaType: "image/png",
      }),
    ];
    restoreAttachmentContent(input, pair.join("\n\n"));
    for (const text of ["Please /review-ui ", "First paragraph.\n\n", "  ", ""]) {
      input.value = text;
      const content = readAttachmentContent(input);
      expect(splitAttachmentContent(content)).toEqual({ text, files: pair });
      restoreAttachmentContent(input, content);
      expect(input.value).toBe(text);
    }
  });

  test("mention-text serializes chosen mentions, preserves duplicates in order, and detects atomic boundaries", () => {
    const input = textarea();
    const tomId = crypto.randomUUID();
    input.value = `Please check ${chooseMention({ id: tomId, name: "Tom Development" }, input)} now.`;
    expect(input.value).toBe("Please check @Tom Development now.");
    expect(readAttachmentContent(input)).toBe(
      `Please check [@Tom Development](kabiro-person:${tomId}) now.`,
    );
    expect(markdownHTML(readAttachmentContent(input))).toContain("@Tom Development");

    const lisaInput = textarea();
    const lisaId = crypto.randomUUID();
    const stored = `Ask [@Lisa Product](kabiro-person:${lisaId}) and \`[@Lisa Product](kabiro-person:${lisaId})\`.`;
    restoreAttachmentContent(lisaInput, stored);
    expect(lisaInput.value).toBe(
      `Ask @Lisa Product and \`[@Lisa Product](kabiro-person:${lisaId})\`.`,
    );
    expect(attachmentText(stored)).toBe(lisaInput.value);
    expect(readAttachmentContent(lisaInput)).toBe(stored);

    const maxInput = textarea();
    const maxId = crypto.randomUUID();
    chooseMention({ id: maxId, name: "Max Mustermann" }, maxInput);
    for (const literal of [
      "@Someone else",
      "@Max Mustermanns",
      "mail@Max Mustermann",
      "`@Max Mustermann`",
    ])
      expect(serializeMentions(literal, maxInput)).toBe(literal);
    expect(serializeMentions("Hi @Max Mustermann!", maxInput)).toBe(
      `Hi [@Max Mustermann](kabiro-person:${maxId})!`,
    );

    const twinInput = textarea();
    const t1 = crypto.randomUUID();
    const t2 = crypto.randomUUID();
    chooseMention({ id: t1, name: "Sam Twin" }, twinInput);
    chooseMention({ id: t2, name: "Sam Twin" }, twinInput);
    expect(serializeMentions("@Sam Twin and @Sam Twin", twinInput)).toBe(
      `[@Sam Twin](kabiro-person:${t1}) and [@Sam Twin](kabiro-person:${t2})`,
    );
    expect(serializeMentions("@Sam Twin", textarea())).toBe("@Sam Twin");

    chooseMention({ id: crypto.randomUUID(), name: "Ina Atomic" }, textarea());
    expect(mentionEndingAt("Hello @Ina Atomic", "Hello @Ina Atomic".length)).toBe(
      "@Ina Atomic".length,
    );
    expect(mentionEndingAt("Hello @Ina Atomic ", "Hello @Ina Atomic ".length)).toBe(0);
    expect(mentionEndingAt("x@Ina Atomic", "x@Ina Atomic".length)).toBe(0);
    expect(readableMentions("no links")).toBe("no links");
  });

  test("upload-state registry, formatting, HTTP routes, and build-browser MCP endpoint", async () => {
    const reg = createUploadDraftRegistry();
    expect({
      busy: isDraftBusy(reg.get("k")),
      err: draftError(reg.get("k")),
      retry: draftRetryFiles(reg.get("k")),
    }).toEqual({
      busy: false,
      err: "",
      retry: [],
    });
    reg.update("k", { phase: { kind: "uploading", status: "Uploading a.png…" } });
    expect(isDraftBusy(reg.get("k"))).toBe(true);
    expect(draftStatus(reg.get("k"), false)).toBe("Uploading a.png…");
    const retryFile = new File(["x"], "a.png", { type: "image/png" });
    reg.update("k", {
      phase: { kind: "retryable", error: "Upload failed.", retryFiles: [retryFile] },
    });
    expect({
      busy: isDraftBusy(reg.get("k")),
      err: draftError(reg.get("k")),
      retry: draftRetryFiles(reg.get("k")),
    }).toEqual({
      busy: false,
      err: "Upload failed.",
      retry: [retryFile],
    });
    reg.clear("k");
    expect(draftError(reg.get("k"))).toBe("");

    expect(formatFileSize(512)).toBe("512 B");
    expect(formatFileSize(2048)).toBe("2 KiB");
    expect(formatFileSize(2 * 1024 * 1024)).toBe("2 MiB");
    expect(detectAttachmentFileType(new File(["x"], "spec.md"))).toBe("text/markdown");
    expect(detectAttachmentFileType(new File(["x"], "archive.zip"))).toBeUndefined();
    expect(formatSizeRestrictions({ kind: "loading" }, true)).toBe(" · Loading size limits…");
    expect(formatSizeRestrictions({ kind: "unavailable" }, true)).toBe(
      " · Size limits unavailable",
    );
    expect(
      formatSizeRestrictions(
        { kind: "ready", limits: { fileBytes: 5 * 1024 * 1024, messageBytes: 10 * 1024 * 1024 } },
        true,
      ),
    ).toBe(" · 5 MiB per file · 10 MiB total");
    expect(formatPrivacyNotice(undefined, "draft-1")).toBe(
      "New files stay private until this Ticket is created.",
    );
    expect(
      formatSelectionSummary({
        count: 0,
        queuedCount: 2,
        uploaded: [],
        limitsState: { kind: "loading" },
        sizeRestrictions: " · Loading size limits…",
      }),
    ).toBe("2 ready to attach");

    const id = crypto.randomUUID();
    const project = crypto.randomUUID();
    const actor = crypto.randomUUID();
    const effects: unknown[][] = [];
    const routes = createAttachmentRoutes({
      limits: { fileBytes: 4, messageBytes: 8 },
      metadata: async (...a: unknown[]) => {
        effects.push(["metadata", ...a]);
        return { bytes: 3 };
      },
      upload: async (...a: unknown[]) => {
        effects.push(["upload", ...a]);
        return { state: "ready" };
      },
      read: async (...a: unknown[]) => {
        effects.push(["read", ...a]);
        return new Response(new Uint8Array([1, 2, 3]), {
          headers: { "cache-control": "no-store" },
        });
      },
    } as unknown as ReturnType<typeof createAttachmentStore>);
    for (const [path, method] of [
      [`/api/projects/${project}/attachments`, "GET"],
      [`/api/projects/${project}/attachments`, "POST"],
      [`/api/projects/${project}/attachment-drafts/${id}`, "PUT"],
      [`/api/attachments/${id}/metadata`, "GET"],
    ] as const)
      expect(
        await routes(new Request(`https://kabiro.test${path}`, { method }), actor),
      ).toBeUndefined();
    expect(effects).toEqual([]);
    const orig = fixtureValue(
      await routes(new Request(`https://kabiro.test/api/attachments/${id}`), actor),
      "orig",
    );
    expect(new Uint8Array(await orig.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
    expect(orig.headers.get("cache-control")).toBe("no-store");
    await routes(new Request(`https://kabiro.test/api/attachments/${id}/previews/2`), actor);
    expect(effects).toEqual([
      ["read", actor, id, undefined],
      ["read", actor, id, 2],
    ]);
    const uploaded = fixtureValue(
      await routes(
        new Request(`https://kabiro.test/api/attachments/${id}`, {
          method: "PUT",
          body: new Uint8Array([9, 8, 7]),
        }),
        actor,
      ),
      "upload",
    );
    expect(await uploaded.json()).toEqual({ state: "ready" });
    expect(effects.at(-1)).toEqual(["upload", actor, id, new Uint8Array([9, 8, 7])]);
    const before = effects.length;
    await expect(
      routes(
        new Request(`https://kabiro.test/api/attachments/${id}`, {
          method: "PUT",
          body: new Uint8Array([1, 2, 3, 4]),
        }),
        actor,
      ),
    ).rejects.toMatchObject({ status: 409 });
    expect(effects.slice(before)).toEqual([["metadata", actor, id]]);

    const mcpCalls: unknown[] = [];
    const endpoint = createBuildBrowserEndpoint(
      {
        authorize: async (_id, auth) =>
          auth === "Bearer owned"
            ? {
                session: {
                  id,
                  ordinal: 1,
                  turnID: id,
                  changeID: id,
                  attemptID: id,
                  generation: 1,
                  agentSessionID: "ses_owned",
                  ownerID: id,
                  state: "active" as const,
                },
                ownerToken: "owned",
              }
            : null,
        authorizeRuntime: async () => null,
        call: async () => {
          throw new Error("No browser action");
        },
      },
      undefined,
      undefined,
      {
        tools: () => attachmentToolCatalogue,
        discover: async () => {},
        call: async (turnID, token, call) => {
          mcpCalls.push({ turnID, token, call });
          return { content: [{ type: "text", text: "Owned attachment" }] };
        },
      },
    );
    const mcpReq = (args: unknown) =>
      new Request("http://owned/fixed", {
        method: "POST",
        headers: { authorization: "Bearer owned", "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "attachment_read", arguments: args, _meta: { progressToken: 7 } },
        }),
      });
    expect((await (await endpoint(mcpReq({ id }), id)).json()).result.content[0].text).toBe(
      "Owned attachment",
    );
    expect(mcpCalls).toHaveLength(1);
    expect(
      (await (await endpoint(mcpReq({ id, ownerToken: "forged" }), id)).json()).error.code,
    ).toBe(-32602);
    expect(mcpCalls).toHaveLength(1);
  });
});
