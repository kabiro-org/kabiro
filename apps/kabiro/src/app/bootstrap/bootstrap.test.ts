import { expect, mock, test } from "bun:test";
import { createBootstrapService } from "./service";

const baseOptions = {
  policy: () => ({ companySignIn: false, sessionDays: 7 }),
  forgeOrigins: { browser: "https://forge.test", transport: "http://forge.internal" },
  modelAvailability: async () => false,
};

test("Bootstrap projects public session fields and attachment limits", async () => {
  const availability = mock(async () => true);
  const service = createBootstrapService({
    ...baseOptions,
    modelAvailability: availability,
  });
  expect((await service.get(null)).session).toBeNull();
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
  expect(availability).toHaveBeenCalledTimes(2);
  expect(authed.attachmentLimits.fileBytes).toBeGreaterThan(0);
  expect(authed.attachmentLimits.messageBytes).toBeGreaterThan(0);
  expect(typeof authed.attachmentLimits.configured).toBe("boolean");
});
