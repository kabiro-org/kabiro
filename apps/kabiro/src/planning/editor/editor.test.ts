import { describe, expect, spyOn, test } from "bun:test";
import { Editor } from "@tiptap/core";
import { undo, undoDepth } from "@tiptap/pm/history";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import { DecorationSet } from "@tiptap/pm/view";
import { toHtml } from "hast-util-to-html";
import {
  documentExtensions,
  insertDocumentText,
  preserveDocumentSelection,
  readDocumentActiveMarks,
} from "./document-editor";
import {
  documentBlocks,
  documentSlash,
  editorPopoverPosition,
  filterDocumentBlocks,
  localizedDocumentBlocks,
  voiceSlashCommand,
} from "./document-model";
import { codeBlockHighlighter, highlightedCode, markdownHTML } from "./markdown";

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

  test("slash parsing, block filtering, popover position, active marks, callouts/toggles, and HTML rendering", () => {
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
      ["> [!NOTE]\n> Heads up", "callout"],
      ["<details>\n<summary>More</summary>\n\nInside\n</details>", "toggle"],
      ["- Bullet", "bullet-list"],
      ["1. Step", "numbered-list"],
      ["- [ ] Task", "checklist"],
    ] as const)
      withEditor(md, (ed) => {
        ed.commands.setTextSelection(ed.state.doc.content.size - 1);
        expect(readDocumentActiveMarks(ed).block).toBe(block);
      });

    for (const [src, type, frag] of [
      ["> [!WARNING]\n> First.\n>\n> Second.", "callout", 'data-callout="warning"'],
      [
        "<details open>\n<summary>Outer</summary>\n\n<details>\n<summary>Inner</summary>\n\nIn.\n</details>\n</details>",
        "toggle",
        '<details class="document-toggle" open>',
      ],
      [
        "<details>\n<summary>Code</summary>\n\n```html\n</details>\n```\n\nInside.\n</details>",
        "toggle",
        "Inside.",
      ],
    ] as const) {
      withEditor(src, (ed) => {
        expect([ed.getJSON().content?.[0]?.type, ed.getMarkdown()]).toEqual([type, src]);
      });
      expect(markdownHTML(src)).toContain(frag);
    }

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
      highlightedCode("const x = 1;", "ts")?.includes("hljs-keyword"),
    ]).toEqual([true, false, false, true, true, false, true, true, undefined, false, true]);
  });
});
