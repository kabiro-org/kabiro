# Kabiro Starter

TanStack Solid Start (Solid 2), Node.js 26, Better Auth, and PostgreSQL.

```sh
npm ci && npm run db:wait && npm run db:migrate && npm run dev
```

Run `npm run check` (hygiene + build + `test/*.test.ts` + `tsc --noEmit`) before submitting changes.
Tests require `DATABASE_URL` and a 32+ char `BETTER_AUTH_SECRET`.

## Native runtime & environment

`.kabiro/system.json` (`runtime`) runs `work` and `postgres` on the Actor's loopback network using the
installation's digest-pinned `starter-work` / `starter-postgres` images (`KABIRO_STARTER_IMAGES` override).
Configure in the Project Environment (literal values, no `${...}` interpolation):

- `POSTGRES_PASSWORD`: strong password for Actor-local PostgreSQL.
- `DATABASE_URL`: `postgres://app:<URL-encoded-password>@127.0.0.1:5432/app`.
- `BETTER_AUTH_SECRET`: 32+ character secret.

## Structure

- `src/start.ts` / `src/server.ts` / `src/client.tsx` / `src/dev.ts`: Start instance, Kabiro proxy-scoped SSR handler, client hydration, and lazy per-mount Vite dev server.
- `src/routes/`: file-based routes (`__root.tsx`, `index.tsx`, `health.ts`, `api/auth/$.ts`). Never edit `src/routeTree.gen.ts`.
- `src/server-functions/`: `createServerFn` RPCs with Zod `.validator(...)` and `sessionMiddleware` / `requireAuthMiddleware`.
- `src/web.tsx`: Solid 2 session UI (`createClientOnlyFn`, `useServerFn`, `action` + `createOptimistic`, `<Loading>`, `<Errored>`).
- `src/db/`: Drizzle schema (`schema.ts`), PostgreSQL client (`client.ts`), readiness probe (`readiness.ts`), and migrations (`drizzle/`).
- `src/otel.ts`: optional OTLP/HTTP JSON span exporter (`OTEL_EXPORTER_OTLP_ENDPOINT`).
- `test/`: HTTP auth, asset isolation, proxy context, and DB readiness tests (`test/application.ts` runs the built Nitro server).

## Production

`npm run build && npm start` serves `.output/server/index.mjs` and immutable `/assets/**` via Nitro (no Vite at runtime).
