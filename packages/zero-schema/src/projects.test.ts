import { expect, test } from "bun:test";
import { desktopBackgroundKeys } from "#domain/interface/background";
import { projectBackgroundValidator } from "./projects";
import { zeroServerMutators } from "./server";

test("Project backgrounds accept only a Project identity and curated artwork", () => {
  const projectId = crypto.randomUUID();
  const validate = projectBackgroundValidator["~standard"].validate;
  for (const desktopBackgroundKey of desktopBackgroundKeys) {
    expect(validate({ projectId, desktopBackgroundKey })).toEqual({
      value: { projectId, desktopBackgroundKey },
    });
  }
  for (const desktopBackgroundKey of [
    "https://example.invalid/painting.jpg",
    "/art/custom.jpg",
    "custom",
    null,
    undefined,
  ]) {
    expect(validate({ projectId, desktopBackgroundKey })).toHaveProperty("issues");
  }
  expect(
    validate({ projectId: "", desktopBackgroundKey: desktopBackgroundKeys[0] }),
  ).toHaveProperty("issues");
});

test.each([
  {
    label: "direct self-cycle",
    epics: [{ id: "11111111-1111-4111-8111-111111111111", parentId: null }],
    epicId: "11111111-1111-4111-8111-111111111111",
    parentId: "11111111-1111-4111-8111-111111111111",
    expectedError: "An Epic cannot be its own parent",
  },
  {
    label: "two-hop parent-child cycle",
    epics: [
      { id: "11111111-1111-4111-8111-111111111111", parentId: null },
      {
        id: "22222222-2222-4222-8222-222222222222",
        parentId: "11111111-1111-4111-8111-111111111111",
      },
    ],
    epicId: "11111111-1111-4111-8111-111111111111",
    parentId: "22222222-2222-4222-8222-222222222222",
    expectedError: "Epic hierarchy cannot contain a cycle",
  },
  {
    label: "multi-hop ancestor cycle",
    epics: [
      { id: "11111111-1111-4111-8111-111111111111", parentId: null },
      {
        id: "22222222-2222-4222-8222-222222222222",
        parentId: "11111111-1111-4111-8111-111111111111",
      },
      {
        id: "33333333-3333-4333-8333-333333333333",
        parentId: "22222222-2222-4222-8222-222222222222",
      },
    ],
    epicId: "11111111-1111-4111-8111-111111111111",
    parentId: "33333333-3333-4333-8333-333333333333",
    expectedError: "Epic hierarchy cannot contain a cycle",
  },
  {
    label: "missing parent epic",
    epics: [{ id: "11111111-1111-4111-8111-111111111111", parentId: null }],
    epicId: "11111111-1111-4111-8111-111111111111",
    parentId: "99999999-9999-4999-8999-999999999999",
    expectedError: "Parent Epic not found",
  },
])(
  "zeroServerMutators.epics.update rejects $label",
  async ({ epics, epicId, parentId, expectedError }) => {
    const projectId = "00000000-0000-4000-8000-000000000001";
    const userId = "00000000-0000-4000-8000-000000000002";
    const fakeDb = {
      execute: async () => [{ allowed: true }],
      query: {
        epic: {
          findFirst: async () => ({ id: epicId, projectId, version: 1 }),
          findMany: async () => epics,
        },
      },
    };
    const fakeTx = {
      location: "server",
      dbTransaction: { wrappedTransaction: fakeDb },
    };
    await expect(
      zeroServerMutators.epics.update.fn({
        tx: fakeTx as never,
        ctx: { userId, systemManager: false },
        args: { projectId, epicId, expectedVersion: 1, parentId },
      }),
    ).rejects.toThrow(expectedError);
  },
);
