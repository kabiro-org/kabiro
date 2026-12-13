import { expect, mock, test } from "bun:test";
import { browserBootstrap } from "./browser-origin";
import type { Bootstrap } from "./contracts";
import { createBootstrapService } from "./service";

const baseOptions = {
  preference: async () => ({ desktopBackgroundKey: "seaport-at-sunrise" as const }),
  policy: () => ({ companySignIn: false, sessionDays: 7 }),
  forgeOrigins: { browser: "https://forge.test", transport: "http://forge.internal" },
  modelAvailability: async () => false,
};

test("Bootstrap projects public session fields and passes through browser origins", async () => {
  const preference = mock(async () => ({ desktopBackgroundKey: "seaport-at-sunrise" as const }));
  const availability = mock(async () => true);
  const service = createBootstrapService({
    ...baseOptions,
    preference,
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

  const input: Bootstrap = {
    session: null,
    identity: { companySignIn: false, sessionDays: 7 },
    uiPreference: { desktopBackgroundKey: "seaport-at-sunrise" },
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
