import type { SkillRole, SkillScope } from "#domain/skills-and-mcp";
import { t } from "../i18n/client";
import { Icon } from "./icon";

export const LIBRARY_ROLES = ["planning", "build"] as const;

export const libraryRoleLabel = (role: SkillRole) =>
  t(role === "planning" ? "common.planning" : "common.build");

export const libraryScopeLabel = (scope: SkillScope) =>
  t(
    scope === "system"
      ? "common.brandName"
      : scope === "project"
        ? "common.project"
        : "settingsOps.scopeOnlyMe",
  );

export function LibraryBackButton(props: {
  disabled?: boolean | undefined;
  class?: string | undefined;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      class={`skill-back inline-flex min-h-7 w-fit items-center gap-1 rounded-xs border-0 bg-transparent px-1.5 py-0.5 text-xs font-medium text-ink-muted hover:bg-row-hover hover:text-ink [&_svg]:size-3.5 ${props.class ?? ""}`}
      disabled={props.disabled}
      onClick={() => props.onClick()}
    >
      <Icon name="chevron-left" />
      <span>{t("settingsOps.backToLibrary")}</span>
    </button>
  );
}
