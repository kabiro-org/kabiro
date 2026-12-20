import { EnvironmentEditor, type SetupEnvEntry } from "./variable-row";

export type { SetupEnvEntry };

export function SetupEnvironmentEditor(props: {
  hints: readonly SetupEnvEntry[];
  values: Readonly<Record<string, string>>;
  disabled?: boolean | undefined;
  onChange(name: string, value: string): void;
  onMergeEntries(entries: readonly { name: string; value: string }[]): void;
}) {
  return (
    <EnvironmentEditor
      mode="setup"
      hints={props.hints}
      values={props.values}
      disabled={props.disabled}
      onChange={props.onChange}
      onMergeEntries={props.onMergeEntries}
    />
  );
}
