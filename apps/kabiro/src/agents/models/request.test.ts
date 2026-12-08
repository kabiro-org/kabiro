import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRequestError, readModelRequest } from "./request";

async function withRoot(prefix: string, run: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const post = (body: BodyInit, signal?: AbortSignal) =>
  new Request("http://owned.invalid", { method: "POST", body, ...(signal ? { signal } : {}) });

test.each([
  [
    '{"model":"owned","reasoning":{"effort":"medium"},"input":[{"type":"message","reasoning":{"effort":"low"}}]}',
    true,
  ],
  [
    '{"reasoning":{"effort":"medium"},"input":[{"reasoning":{"effort":"medium"},"type":"configuration_update"}],"model":"owned"}',
    true,
  ],
  [
    '{"model":"owned","reasoning":{"effort":"medium"},"input":[{"reasoning":{"effort":"low"},"type":"configuration_update"}]}',
    false,
  ],
  [
    '{"model":"owned","reasoning":{"effort":"medium"},"input":[{"type":"configuration_update","reasoning":null}]}',
    false,
  ],
  [
    '{"model":"owned","reasoning":{"effort":"medium"},"input":[{"type":"configuration_update"}]}',
    false,
  ],
  ['{"model":"owned","reasoning":{"effort":null}}', false],
  ['{"model":"owned","reasoning":"medium"}', false],
  [
    '{"model":"owned","reasoning":{"effort":"medium"},"input":{"type":"configuration_update","reasoning":{"effort":"low"}}}',
    true,
  ],
] as const)("streamed model controls retain native semantics: %#", async (body, reasoningValid) => {
  await withRoot("owned-model-request-", async (root) => {
    const bytes = new TextEncoder().encode(body);
    let i = 0;
    const req = post(
      new ReadableStream({
        pull(c) {
          if (i === bytes.byteLength) c.close();
          else c.enqueue(bytes.subarray(i, ++i));
        },
      }),
    );
    const res = await readModelRequest(req, "medium", { temporaryRoot: root });
    try {
      expect(res).toMatchObject({ model: "owned", reasoningValid });
      expect(await res.body.text()).toBe(body);
      const [dir] = await readdir(root);
      if (!dir) throw new Error("Owned spool missing");
      expect((await stat(join(root, dir))).mode & 0o777).toBe(0o700);
      expect((await stat(join(root, dir, "request.json"))).mode & 0o777).toBe(0o600);
    } finally {
      await res.dispose();
    }
    expect(await readdir(root)).toEqual([]);
  });
});

test.each([
  '{"model":"other","model":"owned","reasoning":{"effort":"medium"}}',
  '{"model":"owned","reasoning":{"effort":"low","effort":"medium"}}',
  '{"model":"owned","input":[],"input":[{"type":"configuration_update","reasoning":{"effort":"low"}}]}',
  '{"model":"owned","input":[{"type":"message","type":"configuration_update"}]}',
  '{"model":"owned","input":[{"type":"configuration_update","reasoning":{"effort":"low","effort":"medium"}}]}',
  '{"model":"owned"} {}',
  '{"model":"owned"',
  "\uFEFF{}",
  "[",
  new Uint8Array([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]),
  `${"[".repeat(257)}0${"]".repeat(257)}`,
  `{"${"x".repeat(65_537)}":0}`,
])("invalid or ambiguous native JSON is rejected without retaining input: %#", async (body) => {
  await withRoot("owned-model-invalid-", async (root) => {
    await expect(
      readModelRequest(post(body), "medium", { temporaryRoot: root }),
    ).rejects.toMatchObject({
      status: 400,
    });
    expect(await readdir(root)).toEqual([]);
  });
});

test("HTTP byte overflow, cancellation, and unavailable storage never retain input", async () => {
  await withRoot("owned-model-overflow-", async (root) => {
    const body = JSON.stringify({ model: "owned", content: "Übung 👋".repeat(8) });
    await expect(
      readModelRequest(post(body), "medium", { temporaryRoot: root, maximumBytes: body.length }),
    ).rejects.toMatchObject({ status: 413 });

    const abort = new AbortController();
    const started = Promise.withResolvers<void>();
    let cancelled = false;
    const reading = readModelRequest(
      post(
        new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode('{"model":"owned"'));
            started.resolve();
          },
          cancel() {
            cancelled = true;
          },
        }),
        abort.signal,
      ),
      "medium",
      { temporaryRoot: root },
    );
    await started.promise;
    abort.abort();
    await expect(reading).rejects.toBeInstanceOf(ModelRequestError);
    expect(cancelled).toBe(true);
    expect(await readdir(root)).toEqual([]);

    let unavailableCancelled = false;
    await expect(
      readModelRequest(
        post(
          new ReadableStream({
            cancel() {
              unavailableCancelled = true;
            },
          }),
        ),
        "medium",
        { temporaryRoot: join(root, "unavailable") },
      ),
    ).rejects.toMatchObject({ status: 503 });
    expect(unavailableCancelled).toBe(true);
    expect(await readdir(root)).toEqual([]);
  });
});
