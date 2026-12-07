import { createSignal, Show } from "solid-js";
import type { SkillContent } from "#domain/conversation/skills";
import { plainErrorMessage } from "../command-error";
import { t } from "../i18n/client";
import { serverCall } from "../server-functions/result";
import { previewRepositorySkill, previewSkillImport } from "../server-functions/skills";
import { Input } from "../ui/input";
import { ChoiceSelect } from "../ui/select";

async function decodeImportFile(
  file: File,
): Promise<{ body: string; encoding: "utf8" | "base64" }> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  try {
    return { body: new TextDecoder("utf-8", { fatal: true }).decode(bytes), encoding: "utf8" };
  } catch {
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return { body: btoa(binary), encoding: "base64" };
  }
}

export function SkillImportPanel(props: {
  onPreview: (preview: { content: SkillContent; warnings: string[] }) => void;
  onCancel: () => void;
}) {
  const [source, setSource] = createSignal("file");
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const [repository, setRepository] = createSignal("");
  const [commit, setCommit] = createSignal("");
  const [path, setPath] = createSignal("");
  async function preview(action: () => Promise<{ content: SkillContent; warnings: string[] }>) {
    if (busy()) return;
    setBusy(true);
    setError("");
    try {
      props.onPreview(await action());
    } catch (cause) {
      setError(
        cause instanceof Error
          ? plainErrorMessage(cause.message)
          : t("settingsOps.skillsImportPreviewError"),
      );
    } finally {
      setBusy(false);
    }
  }
  async function files(list: FileList | null) {
    if (!list?.length) return;
    await preview(async () => {
      const selected = [...list];
      const root = selected.find((file) => file.name === "SKILL.md");
      if (!root) throw new Error(t("settingsOps.skillsImportMissingSkillMd"));
      const prefix = root.webkitRelativePath
        ? root.webkitRelativePath.slice(0, -"SKILL.md".length)
        : "";
      if (selected.length > 65 || selected.reduce((sum, file) => sum + file.size, 0) > 1_400_000)
        throw new Error(t("settingsOps.skillsImportTooLarge"));
      const files = [];
      for (const file of selected) {
        const relative = file.webkitRelativePath || file.name;
        if (prefix && !relative.startsWith(prefix))
          throw new Error(t("settingsOps.skillsImportIncompleteDir"));
        const { body, encoding } = await decodeImportFile(file);
        files.push({ path: relative.slice(prefix.length), body, encoding });
      }
      return serverCall(previewSkillImport({ data: [{ files }] }));
    });
  }
  return (
    <section
      class="skill-import-panel grid max-w-[800px] gap-3 [&_form]:grid [&_form]:gap-3"
      aria-label={t("settingsOps.skillsImportTitle")}
    >
      <header>
        <h3 tabindex="-1">{t("settingsOps.skillsImportTitle")}</h3>
        <p>{t("settingsOps.skillsImportDesc")}</p>
      </header>
      <div class="grid gap-1">
        <span class="text-sm font-medium">{t("settingsOps.skillsImportSource")}</span>
        <ChoiceSelect
          aria-label={t("settingsOps.skillsImportSource")}
          value={source()}
          disabled={busy()}
          options={[
            { value: "file", label: t("settingsOps.skillsImportSourceFile") },
            { value: "directory", label: t("settingsOps.skillsImportSourceDirectory") },
            { value: "repository", label: t("settingsOps.skillsImportSourceRepository") },
          ]}
          onChange={(value) => {
            setSource(value);
            setError("");
          }}
        />
      </div>
      <Show when={source() === "file"}>
        <label>
          SKILL.md
          <input
            type="file"
            accept=".md"
            disabled={busy()}
            onChange={(event) => void files(event.currentTarget.files)}
          />
        </label>
      </Show>
      <Show when={source() === "directory"}>
        <p>{t("settingsOps.skillsImportDirHelp")}</p>
        <label>
          {t("settingsOps.skillsImportSourceDirectory")}
          <input
            type="file"
            multiple
            {...{ webkitdirectory: "" }}
            disabled={busy()}
            onChange={(event) => void files(event.currentTarget.files)}
          />
        </label>
      </Show>
      <Show when={source() === "repository"}>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void preview(() =>
              serverCall(
                previewRepositorySkill({
                  data: [
                    {
                      repository: repository(),
                      commit: commit(),
                      path: path(),
                    },
                  ],
                }),
              ),
            );
          }}
        >
          <p>{t("settingsOps.skillsImportRepoHelp")}</p>
          <label>
            {t("settingsOps.skillsImportRepoUrl")}
            <Input
              required
              type="url"
              placeholder="https://github.com/owner/repository"
              disabled={busy()}
              value={repository()}
              onValueChange={setRepository}
            />
          </label>
          <label>
            {t("settingsOps.skillsImportExactCommit")}
            <Input
              required
              pattern="[a-f0-9]{40}"
              placeholder={t("settingsOps.skillsImportCommitPlaceholder")}
              disabled={busy()}
              value={commit()}
              onValueChange={setCommit}
            />
          </label>
          <label>
            {t("settingsOps.skillsImportSkillPath")}
            <Input
              required
              placeholder="skills/my-skill/SKILL.md"
              disabled={busy()}
              value={path()}
              onValueChange={setPath}
            />
          </label>
          <button class="primary-button" type="submit" disabled={busy()}>
            {t("settingsOps.skillsImportPreviewBtn")}
          </button>
        </form>
      </Show>
      <Show when={error()}>
        <p role="alert">{error()}</p>
      </Show>
      <p role="status">{busy() ? t("settingsOps.skillsImportPreparing") : ""}</p>
      <button type="button" class="quiet-button" disabled={busy()} onClick={props.onCancel}>
        {t("settingsOps.backToLibrary")}
      </button>
    </section>
  );
}
