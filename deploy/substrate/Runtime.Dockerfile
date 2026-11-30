# Factory's immutable tools image is also the read-only native image volume
# used by Project entrypoints. Substrate starts each Project container directly.
ARG KABIRO_RUNTIME_HOST_IMAGE
FROM ${KABIRO_RUNTIME_HOST_IMAGE}
ARG KABIRO_RUNTIME_HOST_IMAGE
USER 0:0
RUN printf '%s\n' "$KABIRO_RUNTIME_HOST_IMAGE" \
      | grep -Eq '^[a-zA-Z0-9.:/_-]+@sha256:[a-f0-9]{64}$' \
  && test -x /usr/local/bin/kabiro-runtime-connector \
  && test -x /usr/bin/git
ENTRYPOINT ["/usr/local/bin/kabiro-runtime-connector", "native-parent"]
