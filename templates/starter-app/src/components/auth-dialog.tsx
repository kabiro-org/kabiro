import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@ui-sdk/solid/dialog";
import { createSignal, Show } from "solid-js";
import { authClient, createSubmission } from "../lib/submission.ts";

export function AuthDialog(props: {
  open: boolean;
  onOpenChange(open: boolean): void;
  onAuthenticated(): void;
}) {
  const [signup, setSignup] = createSignal(false);
  const { pending, error, setError, submit } = createSubmission(
    async (form: FormData) => {
      const email = String(form.get("email") ?? "");
      const password = String(form.get("password") ?? "");
      const res = signup()
        ? await authClient().signUp.email({ email, password, name: String(form.get("name") ?? "") })
        : await authClient().signIn.email({ email, password });
      return res.error ? (res.error.message ?? "Could not sign in.") : null;
    },
    () => {
      props.onOpenChange(false);
      props.onAuthenticated();
    },
    "Could not connect. Try again.",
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
      <DialogContent class="fixed inset-0 z-50 m-auto h-fit w-[min(24.5rem,calc(100vw-2rem))] rounded-2xl border border-stone-200/90 bg-white p-6 shadow-2xl outline-none transition-[opacity,scale] data-[starting-style]:scale-95 data-[starting-style]:opacity-0 data-[ending-style]:scale-95 data-[ending-style]:opacity-0">
        <div class="flex items-start justify-between gap-4">
          <div>
            <DialogTitle class="text-lg font-semibold tracking-tight text-slate-900">
              {signup() ? "Create your account" : "Sign in to Team Hub"}
            </DialogTitle>
            <DialogDescription class="mt-1 text-sm text-slate-500">
              {signup()
                ? "Add and pin resources for your team."
                : "Sign in with your account to add, pin, or remove team resources."}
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
          <Show when={signup()}>
            <label class="grid gap-1.5 text-sm font-medium text-slate-700">
              Name
              <input
                name="name"
                autocomplete="name"
                required
                disabled={pending()}
                placeholder="Alex Rivera"
                class="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 outline-none transition focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 disabled:opacity-60"
              />
            </label>
          </Show>

          <label class="grid gap-1.5 text-sm font-medium text-slate-700">
            Email
            <input
              name="email"
              type="email"
              autocomplete="email"
              required
              disabled={pending()}
              placeholder="you@company.com"
              class="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 outline-none transition focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 disabled:opacity-60"
            />
          </label>

          <label class="grid gap-1.5 text-sm font-medium text-slate-700">
            Password
            <input
              name="password"
              type="password"
              minlength={12}
              maxlength={128}
              autocomplete={signup() ? "new-password" : "current-password"}
              required
              disabled={pending()}
              placeholder="At least 12 characters"
              class="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 outline-none transition focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 disabled:opacity-60"
            />
          </label>

          <Show when={error()}>
            <p
              role="alert"
              class="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-700"
            >
              {error()}
            </p>
          </Show>

          <button
            type="submit"
            disabled={pending()}
            class="mt-1 inline-flex h-10 w-full cursor-pointer items-center justify-center rounded-lg bg-slate-900 px-4 text-sm font-medium text-white transition-colors hover:bg-slate-800 disabled:cursor-wait disabled:opacity-60"
          >
            {pending() ? "Please wait…" : signup() ? "Create account" : "Sign in"}
          </button>
        </form>

        <div class="mt-4 border-t border-slate-100 pt-3 text-center">
          <button
            type="button"
            disabled={pending()}
            class="cursor-pointer text-sm font-medium text-indigo-600 transition-colors hover:text-indigo-700 disabled:opacity-60"
            onClick={() => {
              setSignup(!signup());
              setError("");
            }}
          >
            {signup() ? "Already have an account? Sign in" : "Create an account"}
          </button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
