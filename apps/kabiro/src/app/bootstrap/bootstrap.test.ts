import { expect, mock, test } from "bun:test";
import { createHmac } from "node:crypto";
import { browserBootstrap } from "./browser-origin";
import type { Bootstrap } from "./contracts";
import { createBootstrapService } from "./service";

const baseOptions = {
  preference: async () => ({ desktopBackgroundKey: "seaport-at-sunrise" as const }),
  policy: () => ({ companySignIn: false, sessionDays: 7 }),
  forgeOrigins: { browser: "https://forge.test", transport: "http://forge.internal" },
  modelAvailability: async () => false,
  signingKey: "retained-installation-signing-key",
};

test("Bootstrap projects public session fields and isolates planning cache scopes by key & epoch", async () => {
  const preference = mock(async () => ({ desktopBackgroundKey: "seaport-at-sunrise" as const }));
  const availability = mock(async () => true);
  const service = createBootstrapService({
    ...baseOptions,
    preference,
    signingKey: "owned-installation-signing-key",
    modelAvailability: availability,
  });
  expect((await service.get(null)).session).toBeNull();
  expect(preference).not.toHaveBeenCalled();
  const authed = await service.get({
    user: {
      id: "request-user",
      name: "Owned",
      email: "owned@fixture.test",
      privateField: "hidden",
    },
    session: { token: "private-session-token", id: "native-session" },
    systemManager: true,
  });
  expect(authed.session).toEqual({
    user: { id: "request-user", name: "Owned", email: "owned@fixture.test" },
    systemManager: true,
  });
  expect(JSON.stringify(authed)).not.toContain("private-session-token");
  expect(JSON.stringify(authed)).not.toContain("privateField");
  expect(preference).toHaveBeenCalledWith("request-user");
  expect(availability).toHaveBeenCalledTimes(2);

  const first = await createBootstrapService({ ...baseOptions, signingKey: "owned-first-key" }).get(
    null,
  );
  const same = await createBootstrapService({ ...baseOptions, signingKey: "owned-first-key" }).get(
    null,
  );
  const other = await createBootstrapService({ ...baseOptions, signingKey: "owned-new-key" }).get(
    null,
  );
  expect(first.planningCacheScope).toMatch(/^[a-f0-9]{64}$/);
  expect(first.planningCacheScope).toBe(
    createHmac("sha256", "owned-first-key").update("kabiro-planning-cache-v1").digest("hex"),
  );
  expect(same.planningCacheScope).toBe(first.planningCacheScope);
  expect(other.planningCacheScope).not.toBe(first.planningCacheScope);
  expect(JSON.stringify(first)).not.toContain("owned-first-key");

  const srcEpoch = "owned-source-deployment-epoch";
  const restoredEpoch = "owned-restored-deployment-epoch";
  const source = await createBootstrapService({ ...baseOptions, planningCacheEpoch: srcEpoch }).get(
    null,
  );
  const restarted = await createBootstrapService({
    ...baseOptions,
    planningCacheEpoch: srcEpoch,
  }).get(null);
  const restored = await createBootstrapService({
    ...baseOptions,
    planningCacheEpoch: restoredEpoch,
  }).get(null);
  const diffKey = await createBootstrapService({
    ...baseOptions,
    signingKey: "different-key",
    planningCacheEpoch: srcEpoch,
  }).get(null);
  expect(restarted.planningCacheScope).toBe(source.planningCacheScope);
  expect(restored.planningCacheScope).not.toBe(source.planningCacheScope);
  expect(diffKey.planningCacheScope).not.toBe(source.planningCacheScope);
  expect(restored).toEqual({ ...source, planningCacheScope: restored.planningCacheScope });
  expect(JSON.stringify(source)).not.toContain(srcEpoch);
  expect(JSON.stringify(restored)).not.toContain(restoredEpoch);

  const epochs = [undefined, "", "epoch", " epoch", "epoch ", "epoch\0"];
  const scopes = await Promise.all(
    epochs.map(
      async (planningCacheEpoch) =>
        (
          await createBootstrapService(
            planningCacheEpoch === undefined ? baseOptions : { ...baseOptions, planningCacheEpoch },
          ).get(null)
        ).planningCacheScope,
    ),
  );
  expect(new Set(scopes).size).toBe(epochs.length);

  const input: Bootstrap = {
    session: null,
    identity: { companySignIn: false, sessionDays: 7 },
    uiPreference: { desktopBackgroundKey: "seaport-at-sunrise" },
    planningCacheScope: "a".repeat(64),
    modelRelayConfigured: false,
    attachmentLimits: {
      fileBytes: 10 * 1024 * 1024,
      messageBytes: 20 * 1024 * 1024,
      configured: false,
    },
  };
  expect(authed.attachmentLimits.fileBytes).toBeGreaterThan(0);
  expect(authed.attachmentLimits.messageBytes).toBeGreaterThan(0);
  expect(typeof authed.attachmentLimits.configured).toBe("boolean");
  expect(browserBootstrap(input, false, "https://kabiro.test")).toBe(input);
  expect(browserBootstrap(input, true, "http://127.0.0.1:5173")).toBe(input);
});
