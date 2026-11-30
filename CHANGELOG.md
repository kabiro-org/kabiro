# Changelog

All notable changes to **Kabiro** are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0-beta.1] - 2026-11-30

### Highlights

- **Initial Clean Baseline of Kabiro — The Sovereign Open Software Factory** under the Apache-2.0 license with zero telemetry.
- **Requirements-first SDLC:** Manual-by-default specifications, optional AI Interview and technical design, pinned revision approvals, exact-commit verification, independent App QA video recordings, and explicit human Delivery approval.
- **Isolated Kubernetes Workspaces:** Native Project containers via pinned official Substrate + gVisor (`.kabiro/actor-template.json`), browser Theia IDE, live App Previews, real-time Yjs collaboration, and durable `MEMORY` / `ROOTFS` Suspend & Resume.
- **Liquid Glass Desktop & Curated Public-Domain Art:** Bilingual EN/DE interface, streaming offline Voice STT, and six museum-curated maritime and landscape paintings (*Seaport at Sunrise* default).
- **Remote MCP:** Connect local coding agents (OpenCode, Claude Code, Codex) to remote Substrate compute via OAuth PKCE (`/api/mcp`).
- **Hardened Supply Chain & Helm Distribution:** Signed multi-arch (`linux/arm64` & `linux/amd64`) OCI images and signed OCI Helm chart (`oci://ghcr.io/kabiro-org/charts/kabiro`) with Cosign keyless signatures, SBOMs, SLSA provenance, and Trivy security gates.
