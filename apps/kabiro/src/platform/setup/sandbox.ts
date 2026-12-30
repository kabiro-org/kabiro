import { and, eq } from "drizzle-orm";
import type { DbExecutor } from "#db/client";
import { installationSetting, project } from "#db/schema";
import {
  type PersonalSandboxPolicy,
  parseStoredPersonalSandboxPolicy,
  personalSandboxPolicy,
} from "#domain/usage";

const PERSONAL_SANDBOX_POLICY_KEY = "personal_sandbox_policy";
const PERSONAL_SANDBOX_USER_PREFIX = "personal_sandbox:";

export function personalSandboxSlug(userID: string): string {
  const clean = userID
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "")
    .slice(0, 12);
  return `sandbox-${clean || "user"}`;
}

export async function loadPersonalSandboxPolicy(db: DbExecutor): Promise<PersonalSandboxPolicy> {
  const [row] = await db
    .select({ payload: installationSetting.payload })
    .from(installationSetting)
    .where(eq(installationSetting.key, PERSONAL_SANDBOX_POLICY_KEY))
    .limit(1);
  return parseStoredPersonalSandboxPolicy(row?.payload);
}

export async function savePersonalSandboxPolicy(
  db: DbExecutor,
  userID: string,
  input: unknown,
): Promise<PersonalSandboxPolicy> {
  const parsed = personalSandboxPolicy.parse(input);
  const now = new Date();
  await db
    .insert(installationSetting)
    .values({
      key: PERSONAL_SANDBOX_POLICY_KEY,
      payload: parsed,
      updatedBy: userID,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: installationSetting.key,
      set: { payload: parsed, updatedBy: userID, updatedAt: now },
    });
  return parsed;
}

export async function loadExistingPersonalSandbox(
  db: DbExecutor,
  userID: string,
): Promise<{ projectID: string; name: string; slug: string } | null> {
  const [row] = await db
    .select({ payload: installationSetting.payload })
    .from(installationSetting)
    .where(eq(installationSetting.key, `${PERSONAL_SANDBOX_USER_PREFIX}${userID}`))
    .limit(1);
  const projectID = row?.payload?.["projectID"];
  if (typeof projectID === "string" && projectID) {
    const [existing] = await db
      .select({ id: project.id, name: project.name, slug: project.slug })
      .from(project)
      .where(eq(project.id, projectID))
      .limit(1);
    if (existing) return { projectID: existing.id, name: existing.name, slug: existing.slug };
  }
  const slug = personalSandboxSlug(userID);
  const [recovered] = await db
    .select({ id: project.id, name: project.name, slug: project.slug })
    .from(project)
    .where(and(eq(project.slug, slug), eq(project.createdBy, userID)))
    .limit(1);
  if (!recovered) return null;
  await saveUserPersonalSandbox(db, userID, recovered.id).catch(() => {});
  return { projectID: recovered.id, name: recovered.name, slug: recovered.slug };
}

export async function saveUserPersonalSandbox(
  db: DbExecutor,
  userID: string,
  projectID: string,
): Promise<void> {
  const now = new Date();
  await db
    .insert(installationSetting)
    .values({
      key: `${PERSONAL_SANDBOX_USER_PREFIX}${userID}`,
      payload: { projectID },
      updatedBy: userID,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: installationSetting.key,
      set: { payload: { projectID }, updatedBy: userID, updatedAt: now },
    });
}
