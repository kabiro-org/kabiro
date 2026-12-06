FROM ghcr.io/agent-substrate/substrate/ateworker-gvisor@sha256:fd0c6a46d6c69d485856171e632906e774594bea9d00011a4d7038be3e084a2a
# Configuration only: never replace the release worker executable.
COPY deploy/substrate/internal_flags.json /var/run/ko/internal_flags.json
