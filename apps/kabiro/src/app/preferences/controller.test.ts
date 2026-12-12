import { expect, test } from "bun:test";
import type postgres from "postgres";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { defaultDesktopBackgroundKey, type DesktopBackgroundKey } from "#domain/interface";
import { createUIPreferenceController } from "./controller";

test.each([
  { stored: undefined, expected: defaultDesktopBackgroundKey },
  { stored: null, expected: defaultDesktopBackgroundKey },
  { stored: "not-a-background", expected: defaultDesktopBackgroundKey },
  { stored: "the-harvesters", expected: "the-harvesters" },
])("UI preferences read the saved key or default for $stored", async ({ stored, expected }) => {
  const userID = crypto.randomUUID();
  const queries: Array<{ query: string; parameters: unknown[] }> = [];
  const client = {
    unsafe(query: string, parameters: unknown[]) {
      queries.push({ query, parameters });
      return {
        values: async () => (stored === undefined ? [] : [[stored]]),
      };
    },
  } as unknown as postgres.Sql;
  const database = { db: drizzleTransaction(client) } as ReturnType<typeof createDatabase>;
  expect(await createUIPreferenceController(database).get(userID)).toEqual({
    desktopBackgroundKey: expected,
  });
  expect(queries).toHaveLength(1);
  expect(queries[0]?.query).toContain('from "kabiro"."account_access"');
  expect(queries[0]?.query).toContain('"account_access"."user_id" = $1');
  expect(queries[0]?.parameters).toEqual([userID, 1]);
});

test.each([
  "seaport-at-sunrise",
  "the-harvesters",
  "vesuvius-from-portici",
] as const satisfies readonly DesktopBackgroundKey[])(
  "UI preferences write %s directly onto kabiro.account_access",
  async (backgroundKey) => {
    const userID = crypto.randomUUID();
    const queries: Array<{ query: string; parameters: unknown[] }> = [];
    const client = {
      unsafe(query: string, parameters: unknown[]) {
        queries.push({ query, parameters });
        return {
          values: async () => [],
        };
      },
    } as unknown as postgres.Sql;
    const database = { db: drizzleTransaction(client) } as ReturnType<typeof createDatabase>;
    expect(await createUIPreferenceController(database).set(userID, backgroundKey)).toEqual({
      desktopBackgroundKey: backgroundKey,
    });
    expect(queries).toHaveLength(1);
    expect(queries[0]?.query).toContain('insert into "kabiro"."account_access"');
    expect(queries[0]?.query).toContain('on conflict ("user_id") do update set');
    expect(queries[0]?.query).toContain('"desktop_background_key"');
    expect(queries[0]?.parameters).toContain(userID);
    expect(queries[0]?.parameters).toContain(backgroundKey);
  },
);
