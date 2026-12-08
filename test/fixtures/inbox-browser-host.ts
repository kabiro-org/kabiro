import { kabiroProcess } from "./kabiro-process";
import { ownedPostgresServer } from "./postgres-server";

const shutdown = Promise.withResolvers<void>();
process.once("SIGTERM", () => shutdown.resolve());
process.once("SIGINT", () => shutdown.resolve());
const previous = process.env["KABIRO_TEST_POSTGRES"];
const postgres = previous ? undefined : await ownedPostgresServer();
if (postgres) process.env["KABIRO_TEST_POSTGRES"] = JSON.stringify(postgres.identity);
let fixture: Awaited<ReturnType<typeof kabiroProcess>> | undefined;
try {
  fixture = await kabiroProcess();
  await fixture.start();
  console.log(
    JSON.stringify({ fixtureBase: fixture.base, id: fixture.id, databaseURL: fixture.databaseURL }),
  );
  await shutdown.promise;
} finally {
  if (previous === undefined) delete process.env["KABIRO_TEST_POSTGRES"];
  else process.env["KABIRO_TEST_POSTGRES"] = previous;
  await fixture?.dispose();
  await postgres?.dispose();
}
