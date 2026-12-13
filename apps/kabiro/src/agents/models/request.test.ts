import { expect, test } from "bun:test";
import { ModelRequestError, readModelRequest } from "./relay";

const post = (body: BodyInit, options?: { signal?: AbortSignal; headers?: HeadersInit }) =>
  new Request("http://owned.invalid", { method: "POST", body, ...options });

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
  const res = await readModelRequest(req, "medium");
  expect(res).toMatchObject({ model: "owned", reasoningValid, bytes: bytes.byteLength });
  expect(res.body).toBe(body);
});

test.each([
  [
    '{"model":"other","model":"owned","reasoning":{"effort":"medium"}}',
    '{"model":"owned","reasoning":{"effort":"medium"}}',
    true,
  ],
  [
    '{"model":"owned","reasoning":{"effort":"low","effort":"medium"}}',
    '{"model":"owned","reasoning":{"effort":"medium"}}',
    true,
  ],
  [
    '{"model":"owned","input":[],"input":[{"type":"configuration_update","reasoning":{"effort":"low"}}]}',
    '{"model":"owned","input":[{"type":"configuration_update","reasoning":{"effort":"low"}}]}',
    false,
  ],
] as const)(
  "duplicate control keys are canonicalized so upstream sees only validated values: %#",
  async (raw, expectedBody, reasoningValid) => {
    const res = await readModelRequest(post(raw), "medium");
    expect(res).toMatchObject({ model: "owned", reasoningValid, body: expectedBody });
  },
);

test.each([
  '{"model":"owned"} {}',
  '{"model":"owned"',
  "\uFEFF{}",
  "[",
  new Uint8Array([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]),
])("invalid native JSON or UTF-8 is rejected with 400: %#", async (body) => {
  await expect(readModelRequest(post(body), "medium")).rejects.toMatchObject({ status: 400 });
});

test("HTTP byte overflow, content-length guard, missing body, and cancellation", async () => {
  await expect(
    readModelRequest(new Request("http://owned.invalid", { method: "POST" }), "medium"),
  ).rejects.toMatchObject({ status: 400 });

  await expect(
    readModelRequest(
      post('{"model":"owned"}', { headers: { "content-length": "999" } }),
      "medium",
      {
        maximumBytes: 100,
      },
    ),
  ).rejects.toMatchObject({ status: 413 });

  const body = JSON.stringify({ model: "owned", content: "Übung 👋".repeat(8) });
  await expect(
    readModelRequest(post(body), "medium", { maximumBytes: body.length }),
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
      { signal: abort.signal },
    ),
    "medium",
  );
  await started.promise;
  abort.abort();
  await expect(reading).rejects.toBeInstanceOf(ModelRequestError);
  expect(cancelled).toBe(true);
});
