import { useServerFn } from "@tanstack/solid-start";
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@ui-sdk/solid/dialog";
import { Toggle, ToggleGroup } from "@ui-sdk/solid/toggle";
import { createSignal, For, Show } from "solid-js";
import { RESOURCE_CATEGORIES, type ResourceCategory } from "../lib/resources.ts";
import { createSubmission } from "../lib/submission.ts";
import { createResource } from "../server-functions/resources.ts";

const CATEGORY_LABELS: Record<ResourceCategory, string> = {
  docs: "Docs",
  tools: "Tools",
  environments: "Environments",
  team: "Team",
};

export function ResourceDialog(props: {
  open: boolean;
  onOpenChange(open: boolean): void;
  onCreated(): void;
}) {
  const saveResource = useServerFn(createResource);
  const [category, setCategory] = createSignal<ResourceCategory>("tools");
  const { pending, error, setError, submit } = createSubmission(
    async (form: FormData) => {
      await saveResource({
        data: {
          title: String(form.get("title") ?? ""),
          url: String(form.get("url") ?? ""),
          description: String(form.get("description") ?? ""),
          category: category(),
          pinned: form.get("pinned") === "on",
        },
      });
      return null;
    },
    () => {
      props.onOpenChange(false);
      props.onCreated();
    },
    "Could not save resource.",
  );

  return (
    <Dialog
      open={props.open}
      onOpenChange={(next) => {
        if (!next) setError("");
        props.onOpenChange(next);
      }}
    >
      <DialogBackdrop class="fixed inset-0 z-40 bg-stone-950/30 backdrop-blur-xs transition-opacity data-[starting-style]:opacity-0 data-[ending-style]:opacity-0" />
      <DialogContent class="fixed inset-0 z-50 m-auto h-fit w-[min(27rem,calc(100vw-2rem))] rounded-2xl border border-stone-200/90 bg-white p-6 shadow-2xl outline-none transition-[opacity,scale] data-[starting-style]:scale-95 data-[starting-style]:opacity-0 data-[ending-style]:scale-95 data-[ending-style]:opacity-0">
        <div class="flex items-start justify-between gap-4">
          <div>
            <DialogTitle class="text-lg font-semibold tracking-tight text-slate-900">
              Add team resource
            </DialogTitle>
            <DialogDescription class="mt-1 text-sm text-slate-500">
              Share a link, tool, environment, or runbook with everyone on the team.
            </DialogDescription>
          </div>
          <DialogClose class="inline-flex size-8 cursor-pointer items-center justify-center rounded-lg text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-700">
            <span aria-hidden="true">×</span>
            <span class="sr-only">Close</span>
          </DialogClose>
        </div>

        <form
          class="mt-5 grid gap-3.5"
          aria-busy={pending() ? "true" : "false"}
          onSubmit={(e) => {
            e.preventDefault();
            void submit(new FormData(e.currentTarget as HTMLFormElement));
          }}
        >
          <label class="grid gap-1.5 text-sm font-medium text-slate-700">
            Title
            <input
              name="title"
              required
              minlength={2}
              maxlength={100}
              disabled={pending()}
              placeholder="API Reference"
              class="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 outline-none transition focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 disabled:opacity-60"
            />
          </label>

          <label class="grid gap-1.5 text-sm font-medium text-slate-700">
            URL
            <input
              name="url"
              type="url"
              required
              disabled={pending()}
              placeholder="https://internal.company.com/docs"
              class="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 outline-none transition focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 disabled:opacity-60"
            />
          </label>

          <div class="grid gap-1.5">
            <span class="text-sm font-medium text-slate-700">Category</span>
            <ToggleGroup
              aria-label="Resource category"
              deselectable={false}
              value={[category()]}
              onValueChange={([next]) => {
                if (next && (RESOURCE_CATEGORIES as readonly string[]).includes(next)) {
                  setCategory(next as ResourceCategory);
                }
              }}
              class="inline-flex flex-wrap gap-1.5"
            >
              <For each={RESOURCE_CATEGORIES} keyed={(c) => c}>
                {(cat) => (
                  <Toggle
                    value={cat()}
                    class="cursor-pointer rounded-full border border-slate-200 bg-slate-50 px-3 py-1 text-xs font-medium text-slate-600 transition-colors hover:border-slate-300 hover:text-slate-900 aria-pressed:border-slate-900 aria-pressed:bg-slate-900 aria-pressed:text-white"
                  >
                    {CATEGORY_LABELS[cat()]}
                  </Toggle>
                )}
              </For>
            </ToggleGroup>
          </div>

          <label class="grid gap-1.5 text-sm font-medium text-slate-700">
            Description
            <textarea
              name="description"
              rows={2}
              maxlength={240}
              disabled={pending()}
              placeholder="Short note on when and how teammates should use this."
              class="w-full resize-none rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 outline-none transition focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 disabled:opacity-60"
            />
          </label>

          <label class="inline-flex cursor-pointer items-center gap-2 text-sm text-slate-700">
            <input
              type="checkbox"
              name="pinned"
              disabled={pending()}
              class="size-4 rounded border-slate-300 accent-slate-900"
            />
            Pin to top of Team Hub
          </label>

          <Show when={error()}>
            <p
              role="alert"
              class="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-700"
            >
              {error()}
            </p>
          </Show>

          <div class="mt-1 flex items-center justify-end gap-2">
            <DialogClose class="inline-flex h-9 cursor-pointer items-center justify-center rounded-lg border border-slate-200 bg-white px-3.5 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-50">
              Cancel
            </DialogClose>
            <button
              type="submit"
              disabled={pending()}
              class="inline-flex h-9 cursor-pointer items-center justify-center rounded-lg bg-slate-900 px-4 text-sm font-medium text-white transition-colors hover:bg-slate-800 disabled:cursor-wait disabled:opacity-60"
            >
              {pending() ? "Saving…" : "Save resource"}
            </button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
