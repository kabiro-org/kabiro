import { describe, expect, spyOn, test } from "bun:test";
import { Editor, type Node as TipTapNode } from "@tiptap/core";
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
  editorCommandHeight,
  editorPopoverPosition,
  filterDocumentBlocks,
  localizedDocumentBlocks,
  supportsDocumentMarkdown,
  voiceSlashCommand,
} from "./document-model";
import {
  codeBlockHighlighter,
  codeHighlighter,
  documentRepeatsTitle,
  highlightedCode,
  markdownHTML,
} from "./markdown";

function withEditor<T>(
  content: string,
  fn: (editor: Editor) => T,
  onUpdate?: (md: string) => void,
): T {
  const editor = new Editor({
    element: null,
    injectCSS: false,
    extensions: documentExtensions(),
    contentType: "markdown",
    content,
    ...(onUpdate ? { onUpdate: ({ editor: e }) => onUpdate(e.getMarkdown()) } : {}),
  });
  try {
    return fn(editor);
  } finally {
    editor.destroy();
  }
}

function editorState(editor: Editor) {
  return EditorState.create({
    doc: editor.state.doc,
    schema: editor.schema,
    plugins: editor.extensionManager.plugins,
  });
}

function codeDecorations(state: EditorState) {
  return state.plugins.flatMap((plugin) => {
    const decos = plugin.props.decorations?.call(plugin, state);
    return decos instanceof DecorationSet ? decos.find() : [];
  });
}

describe("document editor, selection, and slash commands", () => {
  test("code block bounds, auto-detect, rich markdown round-trip, tables, attachments, and selection preservation", () => {
    const oversized = 'const ready = "<script>&";\n'.padEnd(80_001, " ");
    const hlSpy = spyOn(codeHighlighter, "highlight");
    const autoSpy = spyOn(codeHighlighter, "highlightAuto");
    try {
      for (const lang of ["ts", "kabiro-unknown"]) {
        withEditor(`\`\`\`${lang}\n${oversized}\n\`\`\``, (editor) => {
          const state = editorState(editor);
          expect(codeDecorations(state)).toEqual([]);
          expect(state.doc.firstChild?.textContent).toBe(oversized);
          expect(state.doc.firstChild?.attrs["language"]).toBe(lang);
          expect(editor.getMarkdown()).toBe(`\`\`\`${lang}\n${oversized}\n\`\`\``);
        });
      }
      expect(hlSpy).not.toHaveBeenCalled();
      expect(autoSpy).not.toHaveBeenCalled();
    } finally {
      hlSpy.mockRestore();
      autoSpy.mockRestore();
    }

    const limitText = "const ready = true;\n".padEnd(80_000, " ");
    withEditor(`\`\`\`ts\n${limitText}\n\`\`\``, (editor) => {
      let state = editorState(editor);
      expect(codeDecorations(state).length).toBeGreaterThan(0);
      state = state.apply(
        state.tr.setSelection(TextSelection.create(state.doc, 1)).insertText(" "),
      );
      expect(state.doc.firstChild?.textContent).toBe(` ${limitText}`);
      expect(codeDecorations(state)).toEqual([]);
      state = state.apply(state.tr.delete(1, 2));
      expect(state.doc.firstChild?.textContent).toBe(limitText);
      expect(codeDecorations(state).length).toBeGreaterThan(0);
    });

    const autoSpy2 = spyOn(codeHighlighter, "highlightAuto");
    try {
      withEditor("```kabiro-unknown\nconst ready: boolean = true;\n```", (editor) => {
        const state = editorState(editor);
        expect(autoSpy2).toHaveBeenCalledWith("const ready: boolean = true;");
        expect(codeDecorations(state).length).toBeGreaterThan(0);
        expect(editor.getMarkdown()).toContain("```kabiro-unknown");
      });
    } finally {
      autoSpy2.mockRestore();
    }

    withEditor(
      "## Scope\n\nA **clear** [reference](https://example.com).\n\n- First\n- Second\n\n- [ ] Pending\n- [x] Complete\n\n| Owner | Scope |\n| --- | --- |\n| Developer | Editor |\n\n```ts\nconst ready = true;\n```",
      (editor) => {
        const md = editor.getMarkdown();
        for (const token of [
          "## Scope",
          "**clear**",
          "[reference](https://example.com)",
          "[ ] Pending",
          "[x] Complete",
          "Developer",
          "```ts",
        ])
          expect(md).toContain(token);
        const types = editor.getJSON().content?.map((n) => n.type);
        for (const t of ["table", "taskList", "codeBlock"]) expect(types).toContain(t);
      },
    );

    for (const [md, supported] of [
      ["![Diagram](https://example.com/diagram.png)", false],
      ["[reference]: https://example.com", false],
      ["<aside>Do not drop this.</aside>", false],
      ["| Owner |\n| --- |\n| Developer |", true],
      ["| Owner<br>Scope |\n| --- |\n| Developer |", true],
      ['<br onmouseover="alert(1)">', false],
      ["![Remote](https://example.invalid/pixel.png)", false],
      ["<details>\n<summary>Details</summary>\n\nBody\n</details>", true],
      ["<details open>\n<summary>Open</summary>\n\nBody\n</details>", true],
      ['<details onclick="alert(1)"><summary>Bad</summary>Body</details>', false],
      ['<details><summary onmouseover="x">Bad</summary>Body</details>', false],
      ["> [!NOTE]\n> Keep this visible.", true],
    ] as const)
      expect(supportsDocumentMarkdown(md)).toBe(supported);

    withEditor("| Owner | Scope |\n| --- | --- |\n| Developer | Editor |", (editor) => {
      editor.commands.setTextSelection(3);
      expect(editor.commands.toggleHeaderRow()).toBe(true);
      const first = editor.getMarkdown();
      for (const cell of ["Owner", "Developer", "Editor"]) expect(first).toContain(cell);
      editor.commands.setContent(first, { contentType: "markdown" });
      expect(editor.getMarkdown()).toBe(first);
    });

    const attId = crypto.randomUUID();
    const attBody = `## Design\n\n![Visual reference](/api/attachments/${attId})\n\n[Brief.pdf](/api/attachments/${crypto.randomUUID()})`;
    expect(supportsDocumentMarkdown(attBody)).toBe(true);
    withEditor(attBody, (editor) => {
      expect(editor.getJSON().content?.some((n) => n.type === "image")).toBe(true);
      const saved = editor.getMarkdown();
      expect(saved).toContain(`/api/attachments/${attId}`);
      editor.commands.setContent(saved, { contentType: "markdown" });
      expect(editor.getMarkdown()).toBe(saved);
    });

    withEditor("Old source.\n\nHuman framing.", (editor) => {
      const sel = TextSelection.create(editor.state.doc, editor.state.doc.content.size - 3);
      const next = editor.schema.nodeFromJSON(
        editor.storage.markdown.manager.parse("New source with longer context.\n\nHuman framing."),
      );
      const tr = editor.state.tr.replace(0, editor.state.doc.content.size, next.slice(0));
      preserveDocumentSelection(tr, sel);
      expect(tr.selection.$from.parent.textContent).toBe("Human framing.");
      expect(tr.selection.$from.parentOffset).toBe(sel.$from.parentOffset);
    });
  });

  test("insertDocumentText handles smart spacing, selection replacement, and ProseMirror undo", () => {
    const updates: string[] = [];
    withEditor(
      "Hello world.",
      (editor) => {
        let hist = editorState(editor);
        editor.on("transaction", ({ transaction }) => {
          hist = hist.apply(transaction);
        });
        editor.commands.setTextSelection(6);
        expect(insertDocumentText(editor, "  brave  ")).toBe(true);
        expect(editor.getMarkdown()).toBe("Hello brave world.");
        expect(updates.at(-1)).toBe("Hello brave world.");
        expect(undoDepth(hist)).toBe(1);

        editor.commands.setTextSelection(editor.state.doc.content.size - 1);
        expect(insertDocumentText(editor, "Next sentence.")).toBe(true);
        expect(editor.getMarkdown()).toBe("Hello brave world. Next sentence.");
        expect(insertDocumentText(editor, "   ")).toBe(false);
        expect(undoDepth(hist)).toBe(2);

        const applyUndo = () =>
          undo(hist, (tr) => {
            hist = hist.apply(tr);
          });
        expect(applyUndo()).toBe(true);
        expect(hist.doc.textContent).toBe("Hello brave world.");
        expect(applyUndo()).toBe(true);
        expect(hist.doc.textContent).toBe("Hello world.");
        expect(undoDepth(hist)).toBe(0);
      },
      (md) => updates.push(md),
    );

    withEditor("Ship old feature.", (editor) => {
      expect(insertDocumentText(editor, "new", { from: 6, to: 9 })).toBe(true);
      expect(editor.getMarkdown()).toBe("Ship new feature.");
      expect(insertDocumentText(editor, "dictation", { from: 10, to: 17 })).toBe(true);
      expect(editor.getMarkdown()).toBe("Ship new dictation.");
      expect(insertDocumentText(editor, "it", { from: 3, to: 3 })).toBe(true);
      expect(editor.getMarkdown()).toBe("Sh it ip new dictation.");
      editor.commands.setContent("", { contentType: "markdown" });
      expect(insertDocumentText(editor, "First spoken line")).toBe(true);
      expect(editor.getMarkdown()).toBe("First spoken line");
    });
  });

  test("slash query parsing, block filtering, and popover positioning", () => {
    expect(documentSlash("/t")).toEqual({ query: "t", length: 2 });
    expect(documentSlash("A paragraph /table")).toEqual({ query: "table", length: 6 });
    expect(documentSlash("/voice")).toEqual({ query: "voice", length: 6 });
    for (const nonSlash of ["https://example.com/t", "a/b", "/table "])
      expect(documentSlash(nonSlash)).toBeUndefined();
    expect(filterDocumentBlocks(documentBlocks, "ta").map((b) => b.id)).toEqual([
      "table",
      "acceptance",
    ]);
    expect(filterDocumentBlocks(documentBlocks, "tab").map((b) => b.id)).toEqual(["table"]);
    expect(filterDocumentBlocks(documentBlocks, "t").map((b) => b.id)).toContain("paragraph");
    expect(filterDocumentBlocks(documentBlocks, "unmatched")).toEqual([]);
    const withVoice = [...documentBlocks, voiceSlashCommand];
    for (const q of ["voice", "dictate", "mic"])
      expect(filterDocumentBlocks(withVoice, q).map((b) => b.id)).toEqual(["voice"]);
    expect(filterDocumentBlocks(withVoice, "").map((b) => b.id)).toContain("voice");

    const bounds = { left: 400, top: 120, right: 1100, bottom: 820 };
    const anchor = { left: 430, top: 250, right: 480, bottom: 274 };
    const input = { anchor, bounds, width: 240, height: 40, gap: 8, preferBelow: false };
    const caret = { left: 640, right: 640, top: 499, bottom: 516 };
    const h = editorCommandHeight(caret, bounds, 8, 96);
    expect(h).toBe(296);
    expect(
      editorPopoverPosition({ ...input, anchor: caret, height: h, preferBelow: true }),
    ).toEqual({
      left: 640,
      top: 524,
    });
    expect(editorCommandHeight({ ...caret, top: 790, bottom: 810 }, bounds, 8, 96)).toBe(662);
    expect(editorPopoverPosition(input)).toEqual({ left: 400, top: 202 });
    expect(
      editorPopoverPosition({ ...input, anchor: { ...anchor, left: 1060, right: 1090 } }),
    ).toEqual({
      left: 860,
      top: 202,
    });
    expect(
      editorPopoverPosition({ ...input, anchor: { ...anchor, top: 124, bottom: 148 } }),
    ).toEqual({
      left: 400,
      top: 156,
    });
    expect(editorPopoverPosition({ ...input, preferBelow: true })).toEqual({ left: 430, top: 282 });
    expect(
      editorPopoverPosition({
        ...input,
        preferBelow: true,
        anchor: { ...anchor, top: 780, bottom: 804 },
      }),
    ).toEqual({ left: 430, top: 732 });
    expect(editorPopoverPosition({ ...input, width: 384, height: 100, align: "start" })).toEqual({
      left: 430,
      top: 142,
    });
    expect(
      editorPopoverPosition({
        ...input,
        bounds: { left: 20, top: 120, right: 370, bottom: 820 },
        anchor: { left: 270, right: 320, top: 155, bottom: 178 },
        width: 384,
        height: 100,
      }),
    ).toEqual({ left: 20, top: 186 });
  });

  test.each([
    ["heading level 1", "# Title", "heading-1"],
    ["heading level 2", "## Section", "heading-2"],
    ["heading level 3", "### Subsection", "heading-3"],
    ["paragraph", "Plain text", "paragraph"],
    ["blockquote", "> Quoted note", "quote"],
    ["callout", "> [!NOTE]\n> Heads up", "callout"],
    ["toggle", "<details>\n<summary>More</summary>\n\nInside\n</details>", "toggle"],
    ["bullet list", "- First bullet", "bullet-list"],
    ["ordered list", "1. First step", "numbered-list"],
    ["task list", "- [ ] Open task", "checklist"],
    ["acceptance spec block", "## Acceptance criteria\n\n- [ ] Works reliably", "acceptance"],
    ["out-of-scope spec block", "## Out of scope\n\n- Legacy IE support", "non-goal"],
  ] as const)("readDocumentActiveMarks detects %s", (_label, md, expectedBlock) => {
    withEditor(md, (editor) => {
      editor.commands.setTextSelection(editor.state.doc.content.size - 1);
      expect(readDocumentActiveMarks(editor).block).toBe(expectedBlock);
    });
  });

  test.each([
    [
      "note callout",
      "> [!NOTE]\n> Keep **markdown** intact.",
      "callout",
      { kind: "note" },
      'data-callout="note"',
    ],
    [
      "tip callout",
      "> [!TIP]\n> Prefer keyboard shortcuts.",
      "callout",
      { kind: "tip" },
      'data-callout="tip"',
    ],
    [
      "warning callout",
      "> [!WARNING]\n> First line.\n>\n> Second paragraph.",
      "callout",
      { kind: "warning" },
      'data-callout="warning"',
    ],
    [
      "closed toggle",
      "<details>\n<summary>More details</summary>\n\nHidden body text.\n</details>",
      "toggle",
      { open: false },
      '<details class="document-toggle">',
    ],
    [
      "open toggle",
      "<details open>\n<summary>Expanded section</summary>\n\nVisible body text.\n</details>",
      "toggle",
      { open: true },
      '<details class="document-toggle" open>',
    ],
    [
      "acceptance criteria spec block",
      "## Acceptance criteria\n\n- [ ] Exports CSV cleanly\n- [x] Keeps headers",
      "specBlock",
      { kind: "acceptance" },
      'data-spec-block="acceptance"',
    ],
    [
      "out of scope spec block",
      "## Out of scope\n\n- PDF layout redesign",
      "specBlock",
      { kind: "non-goal" },
      'data-spec-block="non-goal"',
    ],
  ] as const)(
    "round-trips %s in TipTap Markdown and renders safe HTML in markdownHTML",
    (_label, source, expectedType, expectedAttrs, expectedHtmlFragment) => {
      expect(supportsDocumentMarkdown(source)).toBe(true);
      withEditor(source, (editor) => {
        const firstNode = editor.getJSON().content?.[0];
        expect(firstNode?.type).toBe(expectedType);
        expect(firstNode?.attrs).toMatchObject(expectedAttrs);
        const serialized = editor.getMarkdown();
        expect(serialized).toBe(source);
        editor.commands.setContent(serialized, { contentType: "markdown" });
        expect(editor.getMarkdown()).toBe(source);
      });
      const html = markdownHTML(source);
      expect(html).toContain(expectedHtmlFragment);
      expect(html).not.toContain("<script>");
    },
  );

  test("strike, heading levels 1-3, active marks, and grouped slash blocks round-trip cleanly", () => {
    withEditor(
      "# One\n\n## Two\n\n### Three\n\n**bold** *italic* ~~gone~~ `code` [site](https://example.com)",
      (editor) => {
        const md = editor.getMarkdown();
        expect(md).toContain("# One");
        expect(md).toContain("## Two");
        expect(md).toContain("### Three");
        expect(md).toContain("~~gone~~");

        editor.commands.setContent("Hello world", { contentType: "markdown" });
        editor.commands.setTextSelection({ from: 1, to: 6 });
        editor.commands.toggleBold();
        editor.commands.toggleStrike();
        editor.commands.setLink({ href: "https://kabiro.dev" });
        expect(readDocumentActiveMarks(editor)).toMatchObject({
          block: "paragraph",
          bold: true,
          italic: false,
          strike: true,
          code: false,
          linkHref: "https://kabiro.dev",
        });
        editor.commands.unsetLink();
        expect(readDocumentActiveMarks(editor).linkHref).toBeNull();
      },
    );

    const blocks = localizedDocumentBlocks();
    expect(blocks.filter((b) => b.section === "basic").map((b) => b.id)).toEqual([
      "paragraph",
      "heading-1",
      "heading-2",
      "heading-3",
      "bullet-list",
      "numbered-list",
      "checklist",
      "quote",
    ]);
    expect(blocks.filter((b) => b.section === "structure").map((b) => b.id)).toEqual([
      "callout",
      "toggle",
      "code-block",
      "table",
      "divider",
      "image",
      "file",
    ]);
    expect(blocks.filter((b) => b.section === "ticket").map((b) => b.id)).toEqual([
      "acceptance",
      "non-goal",
    ]);
    expect(filterDocumentBlocks(blocks, "h1").map((b) => b.id)).toEqual(["heading-1"]);
    expect(filterDocumentBlocks(blocks, "h2").map((b) => b.id)).toEqual(["heading-2"]);
    expect(filterDocumentBlocks(blocks, "h3").map((b) => b.id)).toEqual(["heading-3"]);
    expect(filterDocumentBlocks(blocks, "callout").map((b) => b.id)).toEqual(["callout"]);
    expect(filterDocumentBlocks(blocks, "toggle").map((b) => b.id)).toEqual(["toggle"]);
    expect(filterDocumentBlocks(blocks, "akzeptanz").map((b) => b.id)).toEqual(["acceptance"]);
    expect(filterDocumentBlocks(blocks, "out-of-scope").map((b) => b.id)).toEqual(["non-goal"]);
  });

  test.each([
    [
      "German acceptance criteria heading normalizes cleanly",
      "## Akzeptanzkriterien\n\n- [ ] Schnelle Ladezeit",
      ["specBlock"],
      "## Acceptance criteria\n\n- [ ] Schnelle Ladezeit",
    ],
    [
      "German out-of-scope heading normalizes cleanly",
      "## Nicht im Umfang\n\n- Kein PDF-Export",
      ["specBlock"],
      "## Out of scope\n\n- Kein PDF-Export",
    ],
    [
      "prose before and after a spec block stays outside the spec block",
      "Intro prose.\n\n## Acceptance criteria\n\n- [ ] First check\n- [ ] Second check\n\nTrailing prose outside block.",
      ["paragraph", "specBlock", "paragraph"],
      "Intro prose.\n\n## Acceptance criteria\n\n- [ ] First check\n- [ ] Second check\n\nTrailing prose outside block.",
    ],
    [
      "adjacent acceptance and out-of-scope blocks stay distinct",
      "Summary.\n\n## Acceptance criteria\n\n- [ ] Fast\n\n## Out of scope\n\n- No redesign",
      ["paragraph", "specBlock", "specBlock"],
      "Summary.\n\n## Acceptance criteria\n\n- [ ] Fast\n\n## Out of scope\n\n- No redesign",
    ],
    [
      "empty acceptance block creates a task list without literal brackets",
      "## Acceptance criteria\n\n- [ ] ",
      ["specBlock"],
      "## Acceptance criteria\n\n- [ ] ",
    ],
  ] as const)(
    "SpecBlockNode tokenizer handles %s",
    (_label, source, expectedTypes, expectedMarkdown) => {
      expect(supportsDocumentMarkdown(source)).toBe(true);
      withEditor(source, (editor) => {
        const nodes = editor.getJSON().content ?? [];
        expect(nodes.map((node) => node.type)).toEqual([...expectedTypes]);
        const md = editor.getMarkdown();
        expect(md.trim()).toBe(expectedMarkdown.trim());
        expect(editor.state.doc.textContent).not.toContain("[ ]");
      });
    },
  );

  test.each([
    [
      "nested details blocks",
      "<details open>\n<summary>Outer</summary>\n\nOuter intro.\n\n<details>\n<summary>Inner</summary>\n\nInner body.\n</details>\n\nOuter outro.\n</details>",
      1,
    ],
    [
      "sibling details blocks",
      "<details>\n<summary>First</summary>\n\nAlpha\n</details>\n\n<details open>\n<summary>Second</summary>\n\nBeta\n</details>",
      2,
    ],
    [
      "details containing fenced code block with literal details tag",
      "<details>\n<summary>HTML snippet</summary>\n\n```html\n<details>\n```\n</details>",
      1,
    ],
    [
      "details containing fenced code block with literal closing details tag",
      "<details>\n<summary>Closing tag</summary>\n\n```html\n</details>\n```\n\nStill inside.\n</details>",
      1,
    ],
  ] as const)(
    "ToggleNode tokenizer safely round-trips %s",
    (_label, source, expectedTopLevelToggles) => {
      withEditor(source, (editor) => {
        const nodes = editor.getJSON().content ?? [];
        expect(nodes.filter((n) => n.type === "toggle")).toHaveLength(expectedTopLevelToggles);
        expect(editor.getMarkdown()).toBe(source);
      });
    },
  );

  test("SpecBlockNode schema restricts children to round-trippable list and paragraph blocks", () => {
    withEditor("## Acceptance criteria\n\n- [ ] Ready", (editor) => {
      const specType = editor.schema.nodes["specBlock"];
      expect(specType).toBeDefined();
      for (const allowed of ["taskList", "bulletList", "orderedList", "paragraph"]) {
        const childType = editor.schema.nodes[allowed];
        expect(childType && specType?.contentMatch.matchType(childType)).toBeTruthy();
      }
      for (const disallowed of ["codeBlock", "callout", "toggle", "table", "specBlock"]) {
        const childType = editor.schema.nodes[disallowed];
        expect(childType && specType?.contentMatch.matchType(childType)).toBeNull();
      }
    });
  });

  test.each([
    {
      name: "callout",
      initialAttrs: { kind: "note", sentinel: "v1" },
      updatedAttrs: { kind: "tip", sentinel: "v2" },
      expectedDispatched: { kind: "warning", sentinel: "v2" },
      expectedDomAttr: ["data-callout", "tip"] as const,
    },
    {
      name: "toggle",
      initialAttrs: { open: true, sentinel: "v1" },
      updatedAttrs: { open: false, sentinel: "v2" },
      expectedDispatched: { open: true, sentinel: "v2" },
      expectedDomAttr: ["data-open", "false"] as const,
    },
  ] as const)(
    "$name NodeView avoids stale node closure across updates and exposes accessible controls",
    ({ name, initialAttrs, updatedAttrs, expectedDispatched, expectedDomAttr }) => {
      type FakeEl = {
        tagName: string;
        className: string;
        contentEditable: string;
        type: string;
        title: string;
        textContent: string;
        innerHTML: string;
        attrs: Record<string, string>;
        children: FakeEl[];
        listeners: Record<string, Array<(event: { preventDefault(): void }) => void>>;
        setAttribute(key: string, value: string): void;
        getAttribute(key: string): string | null;
        append(...nodes: FakeEl[]): void;
        addEventListener(type: string, fn: (event: { preventDefault(): void }) => void): void;
        contains(target: unknown): boolean;
        click(): void;
      };
      const makeEl = (tagName: string): FakeEl => {
        const el: FakeEl = {
          tagName,
          className: "",
          contentEditable: "",
          type: "",
          title: "",
          textContent: "",
          innerHTML: "",
          attrs: {},
          children: [],
          listeners: {},
          setAttribute(key, value) {
            this.attrs[key] = value;
          },
          getAttribute(key) {
            return this.attrs[key] ?? null;
          },
          append(...nodes) {
            this.children.push(...nodes);
          },
          addEventListener(type, fn) {
            const list = this.listeners[type] ?? [];
            list.push(fn);
            this.listeners[type] = list;
          },
          contains(target) {
            return target === this || this.children.some((child) => child.contains(target));
          },
          click() {
            for (const fn of this.listeners["click"] ?? []) fn({ preventDefault() {} });
          },
        };
        return el;
      };

      const prevDocument = globalThis.document;
      globalThis.document = { createElement: makeEl } as unknown as Document;
      try {
        const ext = documentExtensions().find((item) => item.name === name) as TipTapNode;
        expect(ext).toBeDefined();
        const factory = ext.config.addNodeView?.call({} as never);
        expect(factory).toBeDefined();

        const nodeType = { name };
        const dispatched: Array<{ pos: number; attrs: Record<string, unknown> }> = [];
        const fakeEditor = {
          isEditable: true,
          state: {
            tr: {
              setNodeMarkup(pos: number, _type: unknown, attrs: Record<string, unknown>) {
                return { pos, attrs };
              },
            },
          },
          view: {
            dispatch(tr: { pos: number; attrs: Record<string, unknown> }) {
              dispatched.push(tr);
            },
          },
        };
        const view = factory?.({
          node: { type: nodeType, attrs: initialAttrs },
          editor: fakeEditor,
          getPos: () => 4,
        } as never) as unknown as {
          dom: FakeEl;
          update(next: { type: unknown; attrs: Record<string, unknown> }): boolean;
        };

        const button = view.dom.children[0];
        expect(button).toBeDefined();
        if (!button) return;
        expect(button.tagName).toBe("button");
        if (name === "callout") {
          expect(button.title).toContain("Click to change callout tone");
          expect(button.getAttribute("aria-label")).toContain("Click to change callout tone");
        } else {
          expect(button.getAttribute("aria-expanded")).toBe("true");
        }

        expect(view.update({ type: nodeType, attrs: updatedAttrs })).toBe(true);
        expect(view.dom.getAttribute(expectedDomAttr[0])).toBe(expectedDomAttr[1]);

        button.click();
        expect(dispatched).toEqual([{ pos: 4, attrs: expectedDispatched }]);

        if (name === "callout") {
          fakeEditor.isEditable = false;
          button.click();
          expect(dispatched).toHaveLength(1);
        }
      } finally {
        globalThis.document = prevDocument;
      }
    },
  );

  test("editor model and extension exports stay aligned", () => {
    const extensionNames = documentExtensions().map((ext) => ext.name);
    expect(extensionNames).toContain("callout");
    expect(extensionNames).toContain("toggle");
    expect(extensionNames).toContain("toggleSummary");
    expect(extensionNames).toContain("specBlock");
    expect(documentBlocks.map((b) => b.id)).toEqual(localizedDocumentBlocks().map((b) => b.id));
  });
});

describe("markdown rendering and code highlighting", () => {
  test("renders safe HTML, mentions, tables, attachments, citations, wiki links, copy controls, and focusable blocks", () => {
    const fenced = markdownHTML("```ts\n  const x = 1;\n```\n\n3. Third\n4. Fourth");
    expect(fenced).toContain('class="language-ts"');
    expect(fenced).toContain("hljs-keyword");
    expect(fenced.replace(/<[^>]*>/g, "")).toContain("  const x = 1;");
    expect(fenced).toContain('<ol start="3">');
    expect(markdownHTML("`**literal** <script>`")).toContain(
      "<p><code>**literal** &lt;script&gt;</code></p>",
    );
    expect(markdownHTML("[unsafe](javascript:alert(1))")).not.toContain("href=");

    const uid = "10000000-0000-4000-8000-000000000001";
    expect(markdownHTML(`[@Lisa](kabiro-person:${uid})`)).toContain(
      '<span class="kabiro-mention">@Lisa</span>',
    );
    expect(markdownHTML(`[@<script>](kabiro-person:${uid})`)).not.toContain("<script>");
    expect(markdownHTML(`\`[@Lisa](kabiro-person:${uid})\``)).not.toContain(
      'class="kabiro-mention"',
    );

    const rich = markdownHTML(
      "| Name | Status |\n| --- | --- |\n| Counter | Ready |\n\n- outer\n  - inner\n\n- [x] done",
    );
    expect(rich).toContain('<table tabindex="0">');
    expect(rich).toContain("<td>Ready</td>");
    expect(rich.match(/<ul>/g)?.length).toBe(2);
    expect(rich).toContain('disabled=""');
    expect(markdownHTML("| Owner<br>Scope |\n| --- |\n| Developer |")).toContain("Owner<br>Scope");
    expect(markdownHTML('<br onmouseover="alert(1)">')).not.toContain("<br onmouseover");

    for (const xss of [
      "<img src=x onerror=alert(1)>",
      "[link](javascript:alert%281%29)",
      "[link](data:text/html,test)",
      "[link](jav&#x61;script:alert%281%29)",
    ]) {
      const html = markdownHTML(xss);
      expect(html).not.toMatch(/<(?:img|script|iframe)/);
      expect(html).not.toContain('href="javascript:');
      expect(html).not.toContain('href="data:');
    }
    expect(markdownHTML('[safe](https://example.com?q="test")')).toContain(
      'href="https://example.com',
    );

    const id = crypto.randomUUID();
    const img = markdownHTML(`![Visual <reference>](/api/attachments/${id})`);
    for (const frag of [
      `src="/api/attachments/${id}/previews/0"`,
      `href="/api/attachments/${id}" target="_blank"`,
      'aria-label="Open image Visual &lt;reference&gt; in new tab"',
      "Visual &lt;reference&gt;",
    ])
      expect(img).toContain(frag);
    expect(markdownHTML("![External](https://example.invalid/track.png)")).not.toContain("<img");
    expect(markdownHTML("![Inline](data:image/png;base64,AAAA)")).not.toContain("<img");
    expect(markdownHTML(`[Brief.pdf](/api/attachments/${id})`)).toContain(
      'class="kabiro-attachment-file" download',
    );

    expect(documentRepeatsTitle("\n# Kabiro starter\n\nBody", "Kabiro starter")).toBe(true);
    expect(documentRepeatsTitle("# Kabiro starter guide\n", "Kabiro starter")).toBe(false);
    expect(documentRepeatsTitle("## Purpose\n", "Kabiro starter")).toBe(false);
    expect(documentRepeatsTitle("No heading", "")).toBe(false);

    const docCode = markdownHTML('```ts\nconst safe = "<script>";\n```', true);
    for (const frag of [
      'aria-label="Copy code"',
      'class="copy-feedback" data-feedback="idle"',
      "<span data-copy-label>Copy</span>",
      "hljs-keyword",
    ])
      expect(docCode).toContain(frag);
    expect(docCode).not.toContain("<script>");
    expect(markdownHTML("```ts\nconst safe = true;\n```")).not.toContain("Copy code");
    expect(highlightedCode("const safe = true;", "plaintext")).not.toContain("hljs-keyword");

    const cited = markdownHTML(
      "First claim.[^2]\n\nSecond claim.[^5]\n\n`[^2]`\n\nUnknown.[^1]",
      false,
      [
        { reference: 2, label: "Ticket guide" },
        { reference: 5, label: 'Wiki <img src=x onerror="unsafe">' },
      ],
    );
    expect(cited).toContain('First claim.&#8288;<button type="button" class="inline-citation"');
    expect(cited).toContain('data-citation="2"');
    expect(cited).toContain('data-citation="5"');
    expect(cited).toContain("<code>[^2]</code>");
    expect(cited).not.toContain('data-citation="1"');
    expect(cited).not.toContain("<img");
    expect(cited).toContain("&lt;img");
    expect(
      markdownHTML("[link](https://example.com) and [^2]", false, [
        { reference: 2, label: "Guide" },
      ]),
    ).toContain('href="https://example.com"');
    expect(
      markdownHTML("Claim.[^2]", false, [
        { reference: 2, label: "First" },
        { reference: 2, label: "Second" },
      ]),
    ).not.toContain("data-citation");
    expect(
      markdownHTML("```md\n[^2]\n```", false, [{ reference: 2, label: "Guide" }]),
    ).not.toContain("data-citation");

    const wiki = markdownHTML(
      "See #wiki/task-management. Also `#wiki/task-management`.\n\n[Existing](#wiki/task-management) and [#wiki/task-management](https://example.com).\n\n```txt\n#wiki/task-management\n```\n\nUnknown #wiki/missing and #wiki/task-management-extra stay text.",
      true,
      [],
      [{ slug: "task-management", title: "Managing tasks" }],
    );
    expect(wiki).toContain(
      '<a href="#wiki/task-management" rel="noopener noreferrer">Managing tasks</a>.',
    );
    expect(wiki).toContain("<code>#wiki/task-management</code>");
    expect(wiki).toContain('href="#wiki/task-management" rel="noopener noreferrer">Existing</a>');
    expect(wiki).toContain(
      'href="https://example.com" rel="noopener noreferrer">#wiki/task-management</a>',
    );
    expect(wiki).not.toContain('href="#wiki/missing"');
    expect(wiki).not.toContain('href="#wiki/task-management-extra"');
    expect(wiki.match(/href="#wiki\/task-management"/g)).toHaveLength(2);
    expect(markdownHTML("See #wiki/task-management.")).not.toContain("href=");

    const blocks = "```ts\nconst wide = 1;\n```\n\n| A |\n| --- |\n| 1 |";
    expect(markdownHTML(blocks)).toContain('<pre tabindex="0">');
    expect(markdownHTML(blocks)).toContain('<table tabindex="0">');
    const docBlocks = markdownHTML(blocks, true);
    expect(docBlocks).toContain("<pre>");
    expect(docBlocks).not.toContain('<pre tabindex="0">');
    expect(docBlocks).toContain('<table tabindex="0">');
    expect(markdownHTML("`<table>` and &lt;table&gt;")).not.toContain("<table");
  });

  test.each([
    [
      "nested details blocks",
      "<details open>\n<summary>Outer</summary>\n\nOuter intro.\n\n<details>\n<summary>Inner</summary>\n\nInner body.\n</details>\n\nOuter outro.\n</details>",
      2,
      [
        '<details class="document-toggle" open>',
        '<details class="document-toggle"><summary class="document-toggle-summary">Inner</summary>',
        "<p>Inner body.</p>",
        "<p>Outer outro.</p>",
      ],
      ["&lt;/details&gt;"],
    ],
    [
      "closing details tag inside backtick fenced code block",
      "<details>\n<summary>HTML snippet</summary>\n\n```html\n<details>\n  <summary>Literal</summary>\n</details>\n```\n\nAfter code.\n</details>",
      1,
      ['class="language-html"', "<p>After code.</p>\n</div></details>"],
      ["<p>&lt;/details&gt;</p>"],
    ],
    [
      "closing details tag inside tilde fenced code block",
      "<details>\n<summary>Tilde fence</summary>\n\n~~~html\n</details>\n~~~\n\nStill inside.\n</details>",
      1,
      [
        '<summary class="document-toggle-summary">Tilde fence</summary>',
        "<p>Still inside.</p>\n</div></details>",
      ],
      ["<p>&lt;/details&gt;</p>"],
    ],
    [
      "sibling details blocks",
      "<details>\n<summary>First</summary>\n\nAlpha\n</details>\n\n<details open>\n<summary>Second</summary>\n\nBeta\n</details>",
      2,
      ["<p>Alpha</p>", '<details class="document-toggle" open>', "<p>Beta</p>"],
      ["&lt;/details&gt;"],
    ],
  ] as const)(
    "markdownHTML parses balanced details toggles for %s",
    (_label, source, expectedDetailsCount, expectedFragments, unexpectedFragments) => {
      const html = markdownHTML(source);
      expect(html.match(/<details class="document-toggle"/g)).toHaveLength(expectedDetailsCount);
      for (const fragment of expectedFragments) expect(html).toContain(fragment);
      for (const fragment of unexpectedFragments) expect(html).not.toContain(fragment);
    },
  );

  test("codeBlockHighlighter supports registered grammars, options, 80k limit, and oversized bypass", () => {
    for (const [lang, text] of [
      ["ts", "const ready: boolean = true;"],
      ["tsx", "const ready: boolean = true;"],
      ["js", "const ready = true;"],
      ["jsx", "const ready = true;"],
      ["json", '{"ready": true}'],
      ["sh", 'echo "$HOME"'],
      ["shell", 'echo "$HOME"'],
      ["css", "body { color: red; }"],
      ["html", "<strong>Ready</strong>"],
      ["python", "def ready():\n  return True"],
      ["go", "func ready() bool { return true }"],
      ["sql", "SELECT ready FROM tasks;"],
      ["yaml", "ready: true"],
      ["plaintext", "<script>const ready = true;</script>"],
    ] as const) {
      expect(codeBlockHighlighter.registered(lang)).toBe(true);
      expect(codeBlockHighlighter.highlight(lang, text)).toEqual(
        codeHighlighter.highlight(lang, text),
      );
    }
    expect(toHtml(codeBlockHighlighter.highlight("plaintext", "<script>"))).toBe("&#x3C;script>");
    expect(codeBlockHighlighter.listLanguages()).toEqual(codeHighlighter.listLanguages());

    const sample = "const ready: boolean = true;";
    expect(codeBlockHighlighter.highlight("ts", sample, { prefix: "syntax-" })).toEqual(
      codeHighlighter.highlight("ts", sample, { prefix: "syntax-" }),
    );
    expect(
      codeBlockHighlighter.highlightAuto(sample, { subset: ["typescript"], prefix: "syntax-" }),
    ).toEqual(codeHighlighter.highlightAuto(sample, { subset: ["typescript"], prefix: "syntax-" }));
    expect(() => codeBlockHighlighter.highlight("kabiro-unknown", sample)).toThrow(
      "Unknown language",
    );
    expect(highlightedCode(sample, "kabiro-unknown")).toBeUndefined();

    const exact = "const ready = true;\n".padEnd(80_000, " ");
    const over = '  const ready = "<script>&";\n'.padEnd(80_001, " ");
    const hlSpy = spyOn(codeHighlighter, "highlight");
    const autoSpy = spyOn(codeHighlighter, "highlightAuto");
    try {
      expect(toHtml(codeBlockHighlighter.highlight("ts", exact))).toContain("hljs-keyword");
      expect(hlSpy).toHaveBeenCalledWith("ts", exact);
      expect(
        toHtml(codeBlockHighlighter.highlightAuto(exact, { subset: ["typescript"] })),
      ).toContain("hljs-keyword");
      expect(autoSpy).toHaveBeenCalledWith(exact, { subset: ["typescript"] });
      expect(highlightedCode(exact, "ts")).toContain("hljs-keyword");

      hlSpy.mockClear();
      autoSpy.mockClear();
      for (const tree of [
        codeBlockHighlighter.highlight("ts", over),
        codeBlockHighlighter.highlightAuto(over),
      ]) {
        expect(tree.children).toEqual([{ type: "text", value: over }]);
        const html = toHtml(tree);
        expect(html.slice(0, 100)).toContain("&#x3C;script>&#x26;");
        expect(html).not.toContain("<script>");
        expect(html).not.toContain("hljs-");
        expect(html).toEndWith(" ");
      }
      expect(highlightedCode(over, "ts")).toBeUndefined();
      const rendered = markdownHTML(`\`\`\`ts\n${over}\n\`\`\``, true);
      expect(rendered).toContain('class="language-ts"');
      expect(rendered).toContain('aria-label="Copy code"');
      expect(rendered).toContain("&lt;script&gt;&amp;");
      expect(rendered).not.toContain("hljs-");
      expect(hlSpy).not.toHaveBeenCalled();
      expect(autoSpy).not.toHaveBeenCalled();
    } finally {
      hlSpy.mockRestore();
      autoSpy.mockRestore();
    }
  });
});
