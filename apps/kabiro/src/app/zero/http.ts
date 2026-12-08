import { getQuery, mustGetMutator } from "@rocicorp/zero";
import { handleMutateRequest, handleQueryRequest } from "@rocicorp/zero/server";
import { zeroDrizzle } from "@rocicorp/zero/server/adapters/drizzle";
import type { createDatabase } from "#db/client";
import { zeroQueries, zeroSchema } from "#zero-schema";
import { zeroServerMutators } from "#zero-schema/server";
import { createAccessController } from "../../platform/access/api";

type Database = ReturnType<typeof createDatabase>;
type Session = { user: { id: string }; systemManager?: boolean };
type ZeroAccess = Pick<ReturnType<typeof createAccessController>, "isSystemManager">;
const createProvider = (db: Database["db"]) => zeroDrizzle(zeroSchema, db);
const providers = new WeakMap<Database["db"], ReturnType<typeof createProvider>>();
const fallbackAccess = new WeakMap<Database["db"], ZeroAccess>();

function defaultAccess(database: Database): ZeroAccess {
  let controller = fallbackAccess.get(database.db);
  if (!controller) {
    controller = createAccessController(database);
    fallbackAccess.set(database.db, controller);
  }
  return controller;
}

export function zeroDatabase(database: Database) {
  let provider = providers.get(database.db);
  if (!provider) {
    provider = createProvider(database.db);
    providers.set(database.db, provider);
  }
  return provider;
}

export async function handleZeroQuery(
  request: Request,
  database: Database,
  session: Session | null,
  access?: ZeroAccess,
) {
  if (!session) return Response.json({ error: "Authentication required" }, { status: 401 });
  const systemManager =
    session.systemManager ??
    (await (access ?? defaultAccess(database)).isSystemManager(session.user.id));
  const result = await handleQueryRequest({
    schema: zeroSchema,
    request,
    userID: session.user.id,
    handler(name, args) {
      const query = getQuery(zeroQueries, name);
      if (!query) throw new Error(`Unknown Zero query ${name}`);
      return query.fn({ args, ctx: { userId: session.user.id, systemManager } });
    },
  });
  return Response.json(result);
}

export async function handleZeroMutate(
  request: Request,
  database: Database,
  session: Session | null,
) {
  if (!session) return Response.json({ error: "Authentication required" }, { status: 401 });
  const result = await handleMutateRequest({
    dbProvider: zeroDatabase(database),
    request,
    userID: session.user.id,
    handler: (transact) =>
      transact((tx, name, args) => {
        const mutator = mustGetMutator(zeroServerMutators, name);
        return mutator.fn({ args, tx, ctx: { userId: session.user.id } });
      }),
  });
  return Response.json(result);
}
