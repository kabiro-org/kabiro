import { defineRelations } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema.ts";

const relations = defineRelations(schema);

export function createDatabase(url = process.env.DATABASE_URL) {
  if (!url) throw new Error("Set DATABASE_URL in your environment settings");
  const sql = postgres(url, { max: 5, onnotice: () => {} });
  return { sql, db: drizzle({ client: sql, relations }) };
}
