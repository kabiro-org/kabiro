import { describe, expect, spyOn, test } from "bun:test";
import { Editor } from "@tiptap/core";
import { undo, undoDepth } from "@tiptap/pm/history";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import { DecorationSet } from "@tiptap/pm/view";
import { toHtml } from "hast-util-to-html";
import { Lexer } from "marked";
import {
  codeBlockHighlighter,
  documentBlocks,
  documentExtensions,
  documentSlash,
  filterDocumentBlocks,
  insertDocumentText,
  localizedDocumentBlocks,
  preserveDocumentSelection,
  readDocumentActiveMarks,
  voiceSlashCommand,
} from "./document-editor";
import { editorPopoverPosition } from "./document-model";
import {
  highlightCodeLines,
  highlightedCode,
  markdownHTML,
  streamingMarkdownBlocks,
  streamingMarkdownHTML,
} from "./markdown";

function withEditor<T>(content: string, fn: (editor: Editor) => T): T {
  const editor = new Editor({
    element: null,
    injectCSS: false,
    extensions: documentExtensions(),
    contentType: "markdown",
    content,
  });
  try {
    return fn(editor);
  } finally {
    editor.destroy();
  }
}

const codeDecorations = (editor: Editor) => {
  const state = EditorState.create({
    doc: editor.state.doc,
    schema: editor.schema,
    plugins: editor.extensionManager.plugins,
  });
  return state.plugins.flatMap((plugin) => {
    const decos = plugin.props.decorations?.call(plugin, state);
    return decos instanceof DecorationSet ? decos.find() : [];
  });
};

describe("document editor, markdown, and highlighting", () => {
  test.each(["a <pre> <img/src=x/onerror=1>", "a <script> <svg/onload=1>"])(
    "raw-block text cannot inject HTML: %s",
    (source) => {
      for (const render of [markdownHTML, streamingMarkdownHTML]) {
        expect(render(source)).not.toMatch(/<(?:img|svg)\b/i);
        for (let end = 1; end <= source.length; end++)
          expect(render(source.slice(0, end))).not.toMatch(/<(?:img|svg)\b/i);
      }
    },
  );
  test("code bounds, rich markdown round-trip, attachments, selection, undo, and marks", () => {
    const oversized = 'const ready = "<script>&";\n'.padEnd(80_001, " ");
    withEditor(`\`\`\`ts\n${oversized}\n\`\`\``, (ed) => {
      expect([codeDecorations(ed), ed.getMarkdown()]).toEqual([
        [],
        `\`\`\`ts\n${oversized}\n\`\`\``,
      ]);
    });

    const spy = spyOn(codeBlockHighlighter, "highlightAuto");
    try {
      withEditor("```kabiro-unknown\nconst ready: boolean = true;\n```", (ed) => {
        expect(codeDecorations(ed).length).toBeGreaterThan(0);
        expect(spy).toHaveBeenCalledWith("const ready: boolean = true;");
      });
    } finally {
      spy.mockRestore();
    }

    const attId = crypto.randomUUID();
    withEditor(
      `## Scope\n\n**bold** ~~old~~ [ref](https://example.com)\n\n- [ ] Pending\n- [x] Done\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n![Img](/api/attachments/${attId})`,
      (ed) => {
        const md = ed.getMarkdown();
        for (const tok of [
          "## Scope",
          "**bold**",
          "~~old~~",
          "[ ] Pending",
          "[x] Done",
          `/api/attachments/${attId}`,
        ])
          expect(md).toContain(tok);
        expect(ed.getJSON().content?.map((n) => n.type)).toEqual(
          expect.arrayContaining(["table", "taskList", "image"]),
        );
      },
    );

    withEditor("Old source.\n\nHuman framing.", (ed) => {
      const sel = TextSelection.create(ed.state.doc, ed.state.doc.content.size - 3);
      const next = ed.schema.nodeFromJSON(
        ed.storage.markdown.manager.parse("New longer.\n\nHuman framing."),
      );
      const tr = ed.state.tr.replace(0, ed.state.doc.content.size, next.slice(0));
      preserveDocumentSelection(tr, sel);
      expect([tr.selection.$from.parent.textContent, tr.selection.$from.parentOffset]).toEqual([
        "Human framing.",
        sel.$from.parentOffset,
      ]);
    });

    withEditor("Hello world.", (ed) => {
      let hist = EditorState.create({
        doc: ed.state.doc,
        schema: ed.schema,
        plugins: ed.extensionManager.plugins,
      });
      ed.on("transaction", ({ transaction }) => {
        hist = hist.apply(transaction);
      });
      ed.commands.setTextSelection(6);
      expect([
        insertDocumentText(ed, "  brave  "),
        ed.getMarkdown(),
        insertDocumentText(ed, "  "),
        undoDepth(hist),
      ]).toEqual([true, "Hello brave world.", false, 1]);
      expect(
        undo(hist, (tr) => {
          hist = hist.apply(tr);
        }),
      ).toBe(true);
      expect(hist.doc.textContent).toBe("Hello world.");
    });

    withEditor("Ship old feature.", (ed) => {
      expect([insertDocumentText(ed, "new", { from: 6, to: 9 }), ed.getMarkdown()]).toEqual([
        true,
        "Ship new feature.",
      ]);
      ed.commands.setTextSelection({ from: 1, to: 5 });
      ed.commands.toggleBold();
      ed.commands.setLink({ href: "https://kabiro.dev" });
      expect(readDocumentActiveMarks(ed)).toMatchObject({
        block: "paragraph",
        bold: true,
        linkHref: "https://kabiro.dev",
      });
    });
  });

  test("slash parsing, block filtering, popover position, active marks, and HTML rendering", () => {
    expect([
      documentSlash("/t"),
      documentSlash("A /table"),
      documentSlash("https://a.com/t"),
      documentSlash("/table "),
    ]).toEqual([{ query: "t", length: 2 }, { query: "table", length: 6 }, undefined, undefined]);
    const blocks = localizedDocumentBlocks();
    expect(documentBlocks.map((b) => b.id)).toEqual(blocks.map((b) => b.id));
    expect(filterDocumentBlocks(blocks, "tab").map((b) => b.id)).toEqual(["table"]);
    expect(
      filterDocumentBlocks([...documentBlocks, voiceSlashCommand], "mic").map((b) => b.id),
    ).toEqual(["voice"]);

    const base = {
      anchor: { left: 430, top: 250, right: 480, bottom: 274 },
      bounds: { left: 400, top: 120, right: 1100, bottom: 820 },
      width: 240,
      height: 40,
      gap: 8,
      preferBelow: false,
    };
    expect([
      editorPopoverPosition(base),
      editorPopoverPosition({ ...base, preferBelow: true }),
    ]).toEqual([
      { left: 400, top: 202 },
      { left: 430, top: 282 },
    ]);

    for (const [md, block] of [
      ["# Title", "heading-1"],
      ["## Section", "heading-2"],
      ["> Quote", "quote"],
      ["- Bullet", "bullet-list"],
      ["1. Step", "numbered-list"],
      ["- [ ] Task", "checklist"],
    ] as const)
      withEditor(md, (ed) => {
        ed.commands.setTextSelection(ed.state.doc.content.size - 1);
        expect(readDocumentActiveMarks(ed).block).toBe(block);
      });

    const [uid, id] = ["10000000-0000-4000-8000-000000000001", crypto.randomUUID()];
    expect([
      markdownHTML("```ts\nconst x = 1;\n```", true).includes('aria-label="Copy code"'),
      markdownHTML("<img src=x onerror=alert(1)>").includes("<img"),
      markdownHTML("[x](javascript:alert(1))").includes("href="),
      markdownHTML(`[@Lisa](kabiro-person:${uid})`).includes(
        '<span class="kabiro-mention">@Lisa</span>',
      ),
      markdownHTML(`![Ref](/api/attachments/${id})`).includes(
        `src="/api/attachments/${id}/previews/0"`,
      ),
      markdownHTML("![Ext](https://example.invalid/a.png)").includes("<img"),
      markdownHTML("Claim.[^2]", false, [{ reference: 2, label: "Guide" }]).includes(
        'data-citation="2"',
      ),
      markdownHTML("See #wiki/tasks.", true, [], [{ slug: "tasks", title: "Tasks" }]).includes(
        'href="#wiki/tasks"',
      ),
      highlightedCode('const x = "<script>";\n'.padEnd(80_001, " "), "ts"),
      toHtml(codeBlockHighlighter.highlight("ts", "a".repeat(80_001))).includes("hljs-"),
    ]).toEqual([true, false, false, true, true, false, true, true, undefined, false]);
  });

  test("lazy grammars upgrade cached markdown and balance multi-line hunk spans", async () => {
    const code = "/* opening\nstill a comment\n*/ const ready = true;";
    const source = `\`\`\`javascript\n${code}\n\`\`\``;
    const first = markdownHTML(source);
    if (!highlightedCode(code, "js")) expect(first).not.toContain("hljs-comment");
    await expect.poll(() => highlightedCode(code, "js")).toContain("hljs-comment");
    expect(markdownHTML(source)).toContain("hljs-comment");
    const lines = highlightCodeLines(code.split("\n"), "js");
    expect(lines).toHaveLength(3);
    expect(lines[1]).toBe('<span class="hljs-comment">still a comment</span>');
    for (const line of lines)
      expect(line.match(/<span\b/g)?.length ?? 0).toBe(line.match(/<\/span>/g)?.length ?? 0);
    expect(highlightCodeLines(["<unknown>&", ""], "not-supported")).toEqual([
      "&lt;unknown&gt;&amp;",
      "",
    ]);
    expect(markdownHTML("```constructor\nexample\n```")).toContain("example");
    expect(highlightCodeLines(["example"], "__proto__")).toEqual(["example"]);
    expect(highlightCodeLines([], "js")).toEqual([]);
  });

  test.each([16_000, 16_001, 90_000])(
    "bounded markdown cache preserves rendering at %i characters",
    (length) => {
      const source = `# Heading\n\n${"text ".repeat(Math.ceil(length / 5))}`;
      expect(markdownHTML(source)).toContain("<h1>Heading</h1>");
      for (let i = 0; i < 260; i++) markdownHTML(`entry ${i}`);
      expect(markdownHTML(source)).toContain("<h1>Heading</h1>");
      expect(
        markdownHTML("#wiki/tasks", false, [], [{ slug: "tasks", title: "New title" }]),
      ).toContain("New title");
    },
  );

  test("cache skips large inputs and evicts old entries, with compact context keys", () => {
    const parse = spyOn(Lexer.prototype, "lex");
    try {
      const large = "uncached ".repeat(2_001);
      markdownHTML(large);
      markdownHTML(large);
      expect(parse).toHaveBeenCalledTimes(2);
      const small = `cached-${crypto.randomUUID()}`;
      markdownHTML(small);
      markdownHTML(small);
      expect(parse).toHaveBeenCalledTimes(3);
      for (let i = 0; i < 256; i++) markdownHTML(`evict-${small}-${i}`);
      markdownHTML(small);
      expect(parse).toHaveBeenCalledTimes(260);
      expect(markdownHTML("claim[^1]", false, [{ reference: 1, label: "A" }])).toContain(
        'title="A"',
      );
      expect(markdownHTML("claim[^1]", false, [{ reference: 1, label: "B" }])).toContain(
        'title="B"',
      );
    } finally {
      parse.mockRestore();
    }
  });

  test.each(["```", "~~~~"])("streaming blocks stay settled outside %s fences", (fence) => {
    const leading = "First paragraph.\n\n";
    const active = `${fence}js\n/* comment\n\nactive`;
    expect(streamingMarkdownBlocks(leading + active)).toEqual({
      settled: [{ key: 0, text: leading }],
      active,
    });
    const closed = `${active}\n${fence}\n\n`;
    expect(streamingMarkdownBlocks(`${leading}${closed}Trailing`)).toEqual({
      settled: [
        { key: 0, text: leading },
        { key: leading.length, text: closed },
      ],
      active: "Trailing",
    });
  });

  test("streaming settlement preserves list continuations and reference dependencies", () => {
    const list = "1. First\n\n   Continued\n\n";
    expect(streamingMarkdownBlocks(`${list}Trailing`)).toEqual({
      settled: [{ key: 0, text: list }],
      active: "Trailing",
    });
    const reference = "[link][ref]\n\n[ref]: https://example.com\n\nTrailing";
    expect(streamingMarkdownBlocks(reference)).toEqual({ settled: [], active: reference });
    expect(streamingMarkdownBlocks("```js\nopen\n\n")).toEqual({
      settled: [],
      active: "```js\nopen\n\n",
    });
  });
});
