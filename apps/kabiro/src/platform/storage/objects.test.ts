import { describe, expect, spyOn, test } from "bun:test";
import { createPrivateObjects, objectDigest } from "./objects";

describe("S3 private objects client cache & digest", () => {
  const baseConfig = {
    endpoint: "https://s3.cache-test.invalid",
    bucket: "kabiro-cache-test",
    region: "garage",
    accessKeyId: "ak-1",
    secretAccessKey: "sk-1",
  };

  async function resolveViaPrivateObjects(
    config: Partial<typeof baseConfig> = {},
  ): Promise<InstanceType<typeof Bun.S3Client>> {
    const merged = { ...baseConfig, ...config };
    const envKeys = [
      "KABIRO_OBJECT_S3_ENDPOINT",
      "KABIRO_OBJECT_S3_BUCKET",
      "KABIRO_OBJECT_S3_REGION",
      "KABIRO_OBJECT_S3_ACCESS_KEY_ID",
      "KABIRO_OBJECT_S3_SECRET_ACCESS_KEY",
    ] as const;
    const prev = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
    process.env["KABIRO_OBJECT_S3_ENDPOINT"] = merged.endpoint;
    process.env["KABIRO_OBJECT_S3_BUCKET"] = merged.bucket;
    process.env["KABIRO_OBJECT_S3_REGION"] = merged.region;
    process.env["KABIRO_OBJECT_S3_ACCESS_KEY_ID"] = merged.accessKeyId;
    process.env["KABIRO_OBJECT_S3_SECRET_ACCESS_KEY"] = merged.secretAccessKey;
    let instance: InstanceType<typeof Bun.S3Client> | undefined;
    const presignSpy = spyOn(Bun.S3Client.prototype, "presign").mockImplementation(function (
      this: InstanceType<typeof Bun.S3Client>,
    ) {
      instance = this;
      return "https://s3.cache-test.invalid/signed";
    });
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(new Response("ok"));
    try {
      await createPrivateObjects().read("probe-key");
      expect(instance).toBeDefined();
      return instance as InstanceType<typeof Bun.S3Client>;
    } finally {
      presignSpy.mockRestore();
      fetchSpy.mockRestore();
      for (const k of envKeys) {
        if (prev[k] === undefined) delete process.env[k];
        else process.env[k] = prev[k];
      }
    }
  }

  test("objectDigest hashes bytes with SHA-256 hex", () => {
    expect(objectDigest(new TextEncoder().encode("kabiro"))).toMatch(/^[a-f0-9]{64}$/);
  });

  test.each([
    ["identical config reuses client", {}, true],
    ["different endpoint creates distinct client", { endpoint: "https://s3.other.invalid" }, false],
    ["different bucket creates distinct client", { bucket: "kabiro-other-bucket" }, false],
    ["different region creates distinct client", { region: "us-east-1" }, false],
    ["different accessKeyId creates distinct client", { accessKeyId: "ak-2" }, false],
    ["different secretAccessKey creates distinct client", { secretAccessKey: "sk-2" }, false],
  ] as const)("S3 client cache: %s", async (_label, overrides, expectSame) => {
    const first = await resolveViaPrivateObjects();
    const second = await resolveViaPrivateObjects(overrides);
    expect(second === first).toBe(expectSame);
  });

  test("bounds S3 client cache size via LRU eviction", async () => {
    const first = await resolveViaPrivateObjects({ bucket: "evict-bucket-0" });
    for (let i = 1; i <= 16; i++) {
      await resolveViaPrivateObjects({ bucket: `evict-bucket-${i}` });
    }
    const recreated = await resolveViaPrivateObjects({ bucket: "evict-bucket-0" });
    expect(recreated).not.toBe(first);
  });
});
