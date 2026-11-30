# Contributing to Kabiro

Thank you for your interest in contributing to **Kabiro — The Sovereign Open Software Factory**!

## Developer Certificate of Origin (DCO)

All commits must include a `Signed-off-by` trailer certifying that you have the right to submit the work under the Apache-2.0 license:

```sh
git commit -s -m "Describe your change"
```

## Local Setup & Verification

Kabiro uses [mise](https://mise.jdx.dev) for pinned toolchains (`bun`, `node`, `go`, `helm`, `kubeconform`, `kubectl`):

```sh
mise install
mise exec -- bun install --frozen-lockfile
mise exec -- bun run check:docs
mise exec -- bun run db:check && mise exec -- bun run zero:check
mise exec -- bun run format:check && mise exec -- bun run lint && mise exec -- bun run typecheck
mise exec -- bun run test:unit
mise exec -- bun run connector:check:host
mise exec -- bun run substrate:check
```

See [README.md](README.md) and [deploy/helm/kabiro/README.md](deploy/helm/kabiro/README.md) for integration, browser, and Helm verification lanes.
