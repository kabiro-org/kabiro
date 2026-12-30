# Document conversion

`kabiro-doc-convert` is a short-lived, zero-CGO process. It accepts at most 100 MiB
of raw input on stdin and returns image bytes (`image`) or JSON (`pdf`,
`still-thumb`) on stdout. Errors go to stderr; a failed conversion exits nonzero.
The TypeScript caller bounds both output streams, kills cancelled conversions,
and enforces a 60-second deadline. PDFium has no host filesystem mounts and its
WASM linear memory is capped at 512 MiB.

DOCX ZIP validation, Mammoth, and Turndown remain bundled in `kabiro.aot`. The
application's `--convert-docx` mode runs them in a separate, credential-free Bun
process; cancellation kills its process group, including embedded-image
converters. No extra JavaScript artifact or runtime dependency tree is shipped.

```sh
CGO_ENABLED=0 mise exec -- go build -trimpath -o kabiro-doc-convert .
mise exec -- go test -race ./...
mise exec -- go vet ./...
mise exec -- golangci-lint run --config ../../.golangci.yml ./...
```

## Licensing

This service is Apache-2.0, under the repository's `LICENSE`. Runtime dependencies
are permissively licensed; no native renderer, cgo package, or external shared
library is needed. The WebP encoder is the pure-Go DeepTeams implementation.

| Runtime module | License |
| --- | --- |
| `github.com/deepteams/webp` | MIT / BSD-3-Clause (libwebp-derived code) |
| `github.com/klippa-app/go-pdfium` (including `webassembly`) | MIT |
| Embedded PDFium WASM | BSD-3-Clause / Apache-2.0 |
| `github.com/tetratelabs/wazero` | Apache-2.0 |
| `github.com/jolestar/go-commons-pool/v2` | Apache-2.0 |
| `github.com/google/uuid` | BSD-3-Clause |
| `golang.org/x/image`, `golang.org/x/sys`, `golang.org/x/text` | BSD-3-Clause |

`THIRD_PARTY_NOTICES.txt` retains the runtime copyright notices and permissive
license terms and is copied into the production image alongside the repository
license.
