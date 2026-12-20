import { createSignal } from "solid-js";
import type { ProjectSetupFields, ProjectSetupView } from "#domain/project";
import { t } from "../../app/i18n/client";
import { createSettingsAction } from "../../shared/settings-action";
import { createSetupProject } from "../server-functions/platform";

export function createProjectSetupInteraction() {
  const [visible, setVisible] = createSignal(false);
  const [created, setCreated] = createSignal<ProjectSetupView | undefined>(undefined);
  const mutation = createSettingsAction({ fallbackError: t("settingsCore.setupUnavailable") });
  return {
    created,
    visible,
    pending: mutation.busy,
    error: mutation.error,
    setError: mutation.setError,
    show: setVisible,
    open: () => {
      setVisible(true);
      if (!mutation.busy()) mutation.clearError();
    },
    clear: () => {
      setCreated(undefined);
      mutation.clearError();
    },
    async create(fields: ProjectSetupFields, token: string | undefined, commandID: string) {
      const result = await mutation.run(async () => {
        const next = await createSetupProject({
          data: {
            commandID,
            name: fields.name,
            slug: fields.slug,
            kind: fields.kind,
            ...(fields.kind === "import" ? { sourceURL: fields.sourceURL } : {}),
            ...(fields.kind === "import" && token ? { importToken: token } : {}),
          },
        });
        if (!mutation.disposed()) setCreated(next);
      });
      return result.ok;
    },
  };
}
