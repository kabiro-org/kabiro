import { createServerFn } from "@tanstack/solid-start";
import { desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { teamResource } from "../db/schema.ts";
import {
  RESOURCE_CATEGORIES,
  type ResourceCategory,
  type TeamResourceItem,
} from "../lib/resources.ts";
import { database } from "../services.server.ts";
import { requireAuthMiddleware, safeError } from "./middleware.ts";

const categorySchema = z.enum(RESOURCE_CATEGORIES);
const httpUrlSchema = z
  .url("Enter a valid URL starting with http:// or https://.")
  .max(2048)
  .refine((v) => /^https?:\/\//i.test(v), "Only http:// and https:// URLs are supported.");

const createResourceSchema = z.strictObject({
  title: z.string().trim().min(2, "Title must be at least 2 characters.").max(100),
  url: httpUrlSchema,
  description: z.string().trim().max(240).default(""),
  category: categorySchema,
  pinned: z.boolean().default(false),
});

const resourceIdSchema = z.strictObject({ id: z.uuid() });
const emptyInputSchema = z.undefined().optional();

function normalizeCategory(raw: string): ResourceCategory {
  return (RESOURCE_CATEGORIES as readonly string[]).includes(raw)
    ? (raw as ResourceCategory)
    : "tools";
}

export const listResources = createServerFn({ method: "POST" })
  .validator(emptyInputSchema)
  .handler(async (): Promise<TeamResourceItem[]> => {
    const rows = await database.db
      .select({
        id: teamResource.id,
        title: teamResource.title,
        url: teamResource.url,
        description: teamResource.description,
        category: teamResource.category,
        pinned: teamResource.pinned,
        createdAt: teamResource.createdAt,
      })
      .from(teamResource)
      .orderBy(desc(teamResource.pinned), desc(teamResource.createdAt))
      .limit(100);
    return rows.map((row) => ({
      ...row,
      category: normalizeCategory(row.category),
      createdAt: row.createdAt.toISOString(),
    }));
  });

export const createResource = createServerFn({ method: "POST" })
  .middleware([requireAuthMiddleware])
  .validator(createResourceSchema)
  .handler(async ({ context, data }): Promise<TeamResourceItem> => {
    const id = crypto.randomUUID();
    const [inserted] = await context.db
      .insert(teamResource)
      .values({
        id,
        title: data.title,
        url: data.url,
        description: data.description,
        category: data.category,
        pinned: data.pinned,
        createdBy: context.session.user.id,
      })
      .returning({
        id: teamResource.id,
        title: teamResource.title,
        url: teamResource.url,
        description: teamResource.description,
        category: teamResource.category,
        pinned: teamResource.pinned,
        createdAt: teamResource.createdAt,
      });
    if (!inserted) throw safeError("Could not save resource.");
    return {
      id: inserted.id,
      title: inserted.title,
      url: inserted.url,
      description: inserted.description,
      category: normalizeCategory(inserted.category),
      pinned: inserted.pinned,
      createdAt: inserted.createdAt.toISOString(),
    };
  });

export const togglePinResource = createServerFn({ method: "POST" })
  .middleware([requireAuthMiddleware])
  .validator(resourceIdSchema)
  .handler(async ({ context, data }): Promise<{ id: string; pinned: boolean }> => {
    const [updated] = await context.db
      .update(teamResource)
      .set({ pinned: sql`NOT ${teamResource.pinned}`, updatedAt: new Date() })
      .where(eq(teamResource.id, data.id))
      .returning({ id: teamResource.id, pinned: teamResource.pinned });
    if (!updated) throw safeError("Resource not found.");
    return updated;
  });

export const deleteResource = createServerFn({ method: "POST" })
  .middleware([requireAuthMiddleware])
  .validator(resourceIdSchema)
  .handler(async ({ context, data }): Promise<{ id: string }> => {
    const [removed] = await context.db
      .delete(teamResource)
      .where(eq(teamResource.id, data.id))
      .returning({ id: teamResource.id });
    if (!removed) throw safeError("Resource not found.");
    return removed;
  });
