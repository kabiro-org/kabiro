import { z } from "zod";

export type Session = {
  user: {
    id: string;
    name: string;
    email: string;
    image?: string | null | undefined;
  };
  systemManager: boolean;
};

export const managedUserInput = z.strictObject({
  name: z.string().trim().min(1).max(200),
  email: z.email().max(320),
  password: z.string().min(12).max(128),
});

export const memberInput = z.strictObject({
  email: z.email().max(320),
  role: z.enum(["developer", "product-contributor"]),
  manageProject: z.boolean().default(false),
});

export const passwordChangeInput = z.strictObject({
  currentPassword: z.string().min(1).max(1024),
  newPassword: z.string().max(1024),
  confirmPassword: z.string().max(1024),
});

const avatarImageSchema = z
  .string()
  .max(180_000)
  .refine(
    (value) => /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(value),
    "Profile photo must be a PNG, JPEG, or WebP image.",
  );

export const ownProfileInput = z.strictObject({
  name: z.string().trim().min(1).max(120),
  image: avatarImageSchema.nullable().optional(),
});
