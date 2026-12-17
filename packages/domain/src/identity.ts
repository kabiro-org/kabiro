export const passwordPolicy = { minLength: 12, maxLength: 128 } as const;

const PASSWORD_CHANGE_MESSAGES = {
  "current-required": "Enter your current password.",
  mismatch: "The new password and its confirmation differ.",
  "too-short": `The new password needs at least ${passwordPolicy.minLength} characters.`,
  "too-long": `The new password can have at most ${passwordPolicy.maxLength} characters.`,
  unchanged: "Choose a new password that differs from the current one.",
} as const;
type PasswordChangeRefusal = keyof typeof PASSWORD_CHANGE_MESSAGES;

export const passwordChangeMessage = (refusal: PasswordChangeRefusal) =>
  PASSWORD_CHANGE_MESSAGES[refusal];

export class PasswordChangeError extends Error {
  constructor(
    readonly kind: "refused" | "wrong-password" | "locked" | "unavailable",
    message: string,
  ) {
    super(message);
    this.name = "PasswordChangeError";
  }
}

export function checkPasswordChange(input: {
  currentPassword: string;
  newPassword: string;
  confirmPassword: string;
}): PasswordChangeRefusal | undefined {
  if (!input.currentPassword) return "current-required";
  if (input.newPassword.length < passwordPolicy.minLength) return "too-short";
  if (input.newPassword.length > passwordPolicy.maxLength) return "too-long";
  if (input.newPassword !== input.confirmPassword) return "mismatch";
  return input.newPassword === input.currentPassword ? "unchanged" : undefined;
}
