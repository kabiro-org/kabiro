ARG KABIRO_LANGUAGE_TOOLS_IMAGE=kabiro-runtime:language-proof
FROM ${KABIRO_LANGUAGE_TOOLS_IMAGE} AS tools
FROM docker.io/library/node:26.15.0-alpine3.25@sha256:df75aada7d777a1df91caffb68473c444bd6c9704280d878e6d66b4f638a58d3 AS dependencies
WORKDIR /opt/project-seed
COPY test/fixtures/language-project/package.json test/fixtures/language-project/package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
FROM docker.io/library/python:3.14.11-slim-trixie@sha256:03d49e06b761277805c529646a538515c22d7b1e2240fc62b704b0e027a2ae2e
COPY --from=tools /usr/local/bin/kabiro-runtime-connector /usr/local/bin/kabiro-runtime-connector
COPY --from=tools /opt/kabiro/language-tools/node_modules /opt/kabiro/language-tools/node_modules
COPY --from=tools /opt/kabiro/language-tools/glibc /opt/kabiro/language-tools/runtime
COPY --from=dependencies /opt/project-seed /opt/project-seed
RUN mkdir -p /opt/project-seed/node_modules/fixture-dep \
  && printf '%s' '{"name":"fixture-dep","types":"index.d.ts"}' > /opt/project-seed/node_modules/fixture-dep/package.json \
  && printf '%s\n' 'export const payment: { amount: number; currency: string };' > /opt/project-seed/node_modules/fixture-dep/index.d.ts \
  && python -m venv --without-pip /opt/project-venv \
  && /opt/project-venv/bin/python -c 'import sysconfig,pathlib; pathlib.Path(sysconfig.get_path("purelib"),"fixture_amount.py").write_text("def amount() -> int:\n    return 17\n")'
ENV HOME=/tmp
ENV VIRTUAL_ENV=/opt/project-venv
ENTRYPOINT ["kabiro-runtime-connector"]
