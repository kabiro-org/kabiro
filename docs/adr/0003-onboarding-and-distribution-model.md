# Self-Hosted Onboarding, Role-Based First-Run, and Private Repository Import

Status: accepted

Kabiro remains **self-hosted first** on Kubernetes + Substrate — cloud-hosted trials and multi-tenant SaaS are deliberately deferred so onboarding, authentication, and repository import carry zero multi-tenant complexity or external OAuth-app administration overhead. Instead of a generic empty state or a multi-step wizard modal, Kabiro delivers a calm, role-specific first-run experience, a single-field URL-first private repository import powered by HTTPS + PAT with provider-aware token deep-links, and automatic Factory Readiness setup executed and verified by OpenCode inside the project's default Workspace.

## Decision

1. **Distribution scope (Self-Hosted first)**: Optimize first-run and project onboarding strictly for self-hosted single-tenant installations. Do not build a multi-tenant cloud SaaS control plane or hosted trial tier in this phase.
2. **Role-based first-run surfaces (no blocking wizard)**:
   - **System Manager / Factory Engineer (fresh installation)**: A compact 3-step start card directly on the empty stage — (1) connect a BYO LLM key, (2) create a Starter Project or import a repository, (3) optional team invite / MCP copy.
   - **Developer (joining an existing installation)**: Land directly in an assigned project with a dismissible Quick-Connect card exposing the MCP endpoint (`/api/mcp`), SSH key setup link, and a direct ADE entry.
   - **Product Contributor / Non-technical user**: Land directly in an assigned project with a compact 3-point orientation (*Idea → Review Spec → Inspect Live Preview*). Starter Projects automatically seed a ready welcome Ticket alongside the live Main-Preview so newly invited Contributors and evaluators experience the spec + preview loop immediately without weakening administrator RBAC.
3. **URL-first private repository import (HTTPS + PAT with provider deep-links)**:
   - Start with a single repository URL input (accepting URLs with or without `.git`), auto-filling project name/slug, detecting the Git provider (GitHub, GitLab, Azure DevOps, Bitbucket, or self-hosted Git), and displaying the matching Phosphor platform icon.
   - For public repositories, omit the token field completely. For private repositories, reveal one compact inline card with a 1-click deep-link opening the provider's exact token creation page in a new tab (with minimal required scopes shown inline), followed by a single paste-and-verify token input (user copies the token once and pastes it back — no OAuth callback or app registration required). Tokens are bound to the target repository destination and cleared immediately if the URL changes.
   - Replace static environment-only import host allowlists with administrator-configurable self-hosted Git hosts (shared by imports and repository mirrors).
   - Keep Kabiro's internal Forgejo as the isolated execution repository and discard temporary import PATs immediately after import (bidirectional upstream branch sync is deferred to a dedicated future ADR rather than retaining unused credentials).
4. **Automatic Factory Readiness via instant scan + OpenCode**:
   - Immediately after repository import, run the existing deterministic `scanRepositoryAdoption` tree scan (`<1s`, no inference, no container boot) plus real content validation of any present `.kabiro/system.json` / `.forgejo/workflows/kabiro-verification.yml` and `.env.example` variable diff against Development environment secrets.
   - Directly follow with an automatic, serialized **OpenCode onboarding Ticket** inside the project's default Workspace using Kabiro's standard verified Ticket/Change branch lifecycle (protecting `main` and surfacing explicit startup errors/retry when no model or required secrets are configured yet; opt-out checkbox available during import).

## Considered Options

- **Hosted Cloud Trial / Multi-Tenant SaaS alongside onboarding**: Deferred because building tenant isolation or an ephemeral instance control plane competes with making the self-hosted Sovereign Software Factory genuinely effortless first.
- **GitHub App / GitLab OAuth / Azure DevOps OAuth repo picker**: Rejected as the default self-hosted path because every self-hosted installation would have to register, configure, and rotate provider OAuth apps before importing its first private repository.
- **SSH Deploy Keys for private repository import**: Rejected as the universal mechanism because Azure DevOps does not support repository-scoped deploy keys (SSH keys are user-scoped and frequently disabled by enterprise tenant policy), whereas HTTPS + PAT works uniformly across GitHub, GitLab, Azure DevOps, Bitbucket, and self-hosted Git without tenant admin approval.
- **Server-side Orchestrator-only setup (without OpenCode in a Workspace)**: Rejected because while faster to start, the Orchestrator cannot execute builds or tests inside the container to verify that generated `.kabiro/system.json` and verification workflows actually pass.
- **Direct commit of auto-setup files onto `main`**: Rejected because Kabiro protects `main` and `.forgejo/workflows/kabiro-verification.yml` by design, and unverified commits break projects that require runtime secrets before checks can pass.

## Consequences

- Importing a private repository from GitHub, GitLab, Azure DevOps, Bitbucket, or self-hosted Git requires zero cluster-admin OAuth app setup and only a single copy-paste of a scoped PAT via the provider deep-link; temporary import tokens are cleared on URL change and discarded immediately after import.
- `apps/kabiro/src/platform/setup/` evolves from an admin-only modal into the URL-first import + automatic `scanRepositoryAdoption` / content validation trigger, handing off directly to a serialized OpenCode setup Ticket via Kabiro's standard verified Change lifecycle.
- Administrator-configured self-hosted Git import origins are persisted in `installation_setting` and shared between project import and `apps/kabiro/src/integrations/repository-mirrors/`.
- Starter Projects seed a ready welcome Ticket alongside Main-Preview so evaluators and newly invited Contributors immediately experience Kabiro's spec and preview workflow while preserving strict role boundaries.
- **Personal Starter Sandbox (`My Sandbox`)**: Every authenticated user can lazily provision one isolated Starter Sandbox (from the 0-project stage or Project Switcher) with `role: "developer"` and `manageProject: false`, stamped with installation-enforced `ExecutionPolicy` compute and monthly token limits managed by System Managers in **Settings → Usage & Limits** (`personal_sandbox_policy`).
- **Rootless Kaniko Work-Image Builder (`buildProjectWorkImage`)**: Repositories with `.kabiro/images/work/Dockerfile` can be built into Kabiro's built-in Forgejo OCI registry (`FORGEJO__packages__ENABLED=true`) via an isolated, non-root, digest-pinned Kaniko Substrate Actor (`workImageBuilder.kanikoImage` / `KABIRO_KANIKO_IMAGE`) using ephemeral Forgejo machine-user credentials (revoked in `finally`), confirming the `sha256` manifest digest and opening a PR that pins the immutable image reference in `.kabiro/system.json`.
