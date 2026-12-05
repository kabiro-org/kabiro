export type KabiroLanguage = "typescript" | "python";

export function languagePreset(languageID: string): KabiroLanguage | undefined {
  if (["typescript", "typescriptreact", "javascript", "javascriptreact"].includes(languageID))
    return "typescript";
  return languageID === "python" ? "python" : undefined;
}
