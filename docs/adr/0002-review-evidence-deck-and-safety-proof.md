# Review Evidence Deck, Safety Proof, and Run Receipt

Status: accepted

Kabiro replaces QA video recording (`video/webm`, Focus Camera cues, and `RecordingStage`) with a fast, screenshot-first **Evidence Deck** paired with unified decision controls in `WindowChromeBar`, an independent **Safety Proof** backed by verified CI checks and live browser observations, **Carried Approval** for minor human review fixes, and a quiet single-line **Run Receipt** on the Ticket header.

## Decisions

1. **Screenshots-only Evidence Deck & Live Preview Demo-Login**:
   - Each `review_scenario` (guided to 3–5 chapters for ordinary tickets, scaling naturally up to the schema limit of 64 for multi-flow tickets) always renders both `Expected` and `Observed` — including when `status === "passed"` — and replaces plain chapter pills with a compact thumbnail **Filmstrip** (`←/→` to step through scenarios, `C` to comment/pin).
   - Every `app` scenario captures an **Outcome Screenshot (`after`)** at `review_scenario_result`; a **`before` Screenshot** is optional and captured only when an interaction mutates an already-loaded screen so new pages never show blank or unrelated placeholders. `source` scenarios carry text and `file:line` evidence with no image placeholder.
   - Motion, transitions, and ad-hoc exploratory checks use the adjacent **Live Preview** tab, augmented with a 1-click **Demo-Login Autofill** button in the preview toolbar fed through `preview-bridge.ts` from `development`-scoped OpenBao demo credentials (never auto-submitting and never touching production secrets).
2. **Unified Decision Controls in `WindowChromeBar` & Carried Approval (`Fix & auto-deliver`)**:
   - `WindowChromeBar` (`42px`) remains the single fixed decision anchor across both `Review` and `Code` tabs — avoiding a double header and avoiding collisions with `KabiroIsland` or the docked `Sidebar` (ADR-0001).
   - When no open Artifact Feedback threads exist, the right-hand primary action is `Approve & Deliver [A]` (or an amber `Review & Deliver [A]` confirmation guard whenever `delivery === "human-required"` or `safetyProof.level <= 3`).
   - When one or more open feedback threads exist (from screenshot pins or code diff comments), the action switches to a UI-kit **Split-Button**: `Request changes (N) [R] ▾`, whose secondary menu item is **Fix & auto-deliver** (**Carried Approval**, disabled on `human-required` changes).
   - Carried Approval auto-delivers the resulting fix commit only if every hard invariant holds: the approved specification is unchanged, CI checks pass, `delivery !== "human-required"`, no blocking findings remain, and `safetyProof.level` has not regressed. Any violation invalidates carry-over and returns the change to standard human review. (Automatic rebase / merge-queue carry-over is handled separately by delivery orchestration.)
3. **Independent Blast-Radius Safety Proof (Single Reviewer on Substrate)**:
   - `review_report` adds a structured `safetyProof` section: the single core safety invariant (`fact`), an honest **Proof Level 1–5** (`1` claimed, `2` `file:line` cited, `3` failure path traced, `4` real code/test executed, `5` reproduced in the live app), concrete `proof`, confirmed `risks[]` with `file:line`, and `cleared[]`.
   - To preserve strict read-only review isolation without exposing an ad-hoc shell or spawning a second container per review, the single Review Agent uses read-only source inspection, the structured `verificationJobs` CI summary (for Level 4 proofs backed by passed CI tests), and the live browser + Evidence Deck screenshots (for Level 5 proofs reproduced in the running app). Any invariant below Level 4 is surfaced explicitly as **Unproven** — never rounded up.
   - Automatic review-repair prompts (`changes-requested`) pass the failing `review_scenario` (`expected`/`observed`) and failure screenshot alongside blocking findings so fixes land in fewer ping-pong iterations.
4. **Minimalist Run Receipt & `models.dev` Pricing**:
   - `usage_operation` records `ticketId` and run duration (`durationMs`) so each Ticket Change renders a quiet single-line **Run Receipt** (for example `~$0.42 · 3m 12s`) in `TicketDocumentHeader`, separated from the decision buttons and without a telemetry dashboard.
   - Estimated USD pricing uses a cached live `models.dev` catalog refresh backed by a bundled build-time snapshot fallback (keeping air-gapped and egress-restricted sovereign installations working), optional Admin overrides in Settings, and an honest fallback (`3m 12s · 84k tok`, never `$0.00`) when a custom or local model has no known price.

## Considered Options

- **Retain WebM video recording (`RecordingStage` + `focus-camera.ts`) alongside screenshots**: Rejected because video encoding adds significant Substrate browser CPU/storage overhead, slows every review-repair iteration, and makes reviewers scrub timelines instead of scanning clear outcome states; Live Preview already covers motion and exploratory interaction.
- **Dedicated bottom Decision Bar or embedding Decision Controls inside `KabiroIsland`**: Rejected because a bottom bar collides with `KabiroIsland` and breaks Kabiro's top-chrome action convention, while embedding controls inside `KabiroIsland` breaks when the Companion is docked as a `Sidebar` (where no Island exists) and mixes AI chat with deterministic delivery approval.
- **Ad-hoc shell / probe execution inside the review workspace**: Rejected because running arbitrary shell commands inside the ticket workspace weakens read-only review isolation, while spinning up a second ephemeral verification actor per review adds cold-start and infrastructure overhead when Forgejo CI (`verificationJobs`) already executes real tests for Level 4 and the live browser covers Level 5.
- **Mandatory Before/After pairs on every scenario and per-step `Mark reviewed` checkboxes**: Rejected because new screens have no meaningful `before` state and Kabiro's compact chapter counts do not justify extra per-card review state.
- **Runtime-only `models.dev` fetch without a bundled fallback**: Rejected because Sovereign Enterprise installations frequently restrict outbound egress.

## Consequences

- The WebM recording pipeline (`focus-camera.ts`, `RecordingStage`, and video streaming/retention code) is retired in favor of JPEG scenario stills in `review_media` retained alongside the active candidate review.
- Kabiro's UI kit gains a reusable Split-Button primitive used by `WindowChromeBar` for `Request changes (N) ▾` → `Fix & auto-deliver`.
- Candidate Review stays strictly shell-less and read-only (no `review_probe` shell execution), grounding Level 4 in passed CI `verificationJobs` and Level 5 in live browser Evidence Deck runs.
- `usage_operation` and `ticket` schemas gain lightweight attribution and carry-over fields (`ticket_id`, `duration_ms`, and carried-approval intent) without introducing new satellite tables or JSONB history arrays.
