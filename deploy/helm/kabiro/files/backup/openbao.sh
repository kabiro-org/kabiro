# shellcheck source=common.sh
. /scripts/common.sh
load_set

# A raft snapshot needs a token that may read sys/storage/raft/snapshot. By default Kabiro
# creates a least-privilege AppRole for it and stores its login in the Secret
# <release>-backup-openbao, mounted at /openbao-login. backup.openbao.tokenSecret replaces that
# with an operator token at /openbao-token, which is renewed on every run.
login() {
  BAO_TOKEN="$(bao write -field=token auth/approle/login role_id=@/openbao-login/role-id secret_id=@/openbao-login/secret-id)" &&
    [ -n "$BAO_TOKEN" ]
}

snapshot() {
  if [ -s /openbao-token/token ]; then
    BAO_TOKEN="$(cat /openbao-token/token)"
    export BAO_TOKEN
    bao token renew > /dev/null || echo "The snapshot token could not be renewed" >&2
  else
    login || return 1
    export BAO_TOKEN
  fi
  rm -f "$DIR/openbao.snap.part"
  bao operator raft snapshot save "$DIR/openbao.snap.part" &&
    tar -tzf "$DIR/openbao.snap.part" > /tmp/snapshot.list &&
    grep -q '^meta.json$' /tmp/snapshot.list &&
    mv "$DIR/openbao.snap.part" "$DIR/openbao.snap"
}

# Security note: state.tar.gz includes openbao/bootstrap.json (the OpenBao unseal key)
# unless BACKUP_EXCLUDE_OPENBAO_KEY=true is configured (e.g. when using an external KMS
# or separate out-of-band unseal key backup). Keeping state.tar.gz and openbao.snap in the
# same remote bucket allows anyone with read access to that bucket to decrypt the snapshot.
state() {
  rm -f "$DIR/state.tar.gz.part"
  if [ "${BACKUP_EXCLUDE_OPENBAO_KEY:-false}" = "true" ]; then
    tar -C /state -czf "$DIR/state.tar.gz.part" \
      --exclude=./kubernetes-ready.json \
      --exclude=./bootstrap.lock \
      --exclude=./openbao/bootstrap.json . &&
      tar -tzf "$DIR/state.tar.gz.part" > /tmp/state.list &&
      ! grep -q 'openbao/bootstrap.json$' /tmp/state.list &&
      mv "$DIR/state.tar.gz.part" "$DIR/state.tar.gz"
  else
    tar -C /state -czf "$DIR/state.tar.gz.part" \
      --exclude=./kubernetes-ready.json \
      --exclude=./bootstrap.lock . &&
      tar -tzf "$DIR/state.tar.gz.part" > /tmp/state.list &&
      grep -q 'openbao/bootstrap.json$' /tmp/state.list &&
      mv "$DIR/state.tar.gz.part" "$DIR/state.tar.gz"
  fi
}

step state state
if [ -s /openbao-token/token ] || [ -s /openbao-login/secret-id ]; then
  step openbao retry 3 snapshot
else
  rm -f "$DIR/openbao.ok" "$DIR/openbao.skipped"
  : > "$DIR/openbao.failed"
  echo "ERROR: OpenBao snapshot credentials are missing (<release>-backup-openbao Secret or backup.openbao.tokenSecret). Refusing to complete backup without OpenBao snapshot." >&2
fi
