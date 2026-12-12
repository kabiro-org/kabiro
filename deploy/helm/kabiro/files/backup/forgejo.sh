# shellcheck source=common.sh
. /scripts/common.sh
load_set

# Capture Forgejo repositories, data, and app.ini via `forgejo dump`, and when chart-managed
# PostgreSQL is enabled, dump the authoritative `forgejo` database via `pg_dump` (custom format)
# and validate its archive TOC with `pg_restore --list`.
dump_files() {
  rm -f "$DIR/forgejo.tar.gz.part"
  sh /scripts/run.sh exec forgejo.dump kubectl exec --namespace "$BACKUP_NAMESPACE" "$FORGEJO_POD" --container forgejo -- sh -c \
    'set -eu
     umask 077
     temporary="$(mktemp -d "/tmp/kabiro-backup.$1.XXXXXX")"
     cleanup() { rm -rf "$temporary"; }
     trap cleanup EXIT
     trap "exit 143" TERM
     trap "exit 130" INT
     mkdir -p /var/lib/gitea/git/repositories
     forgejo dump --quiet --skip-log --type tar.gz --file "$temporary/files.tar.gz" --tempdir "$temporary" > /dev/null
     cat "$temporary/files.tar.gz"' \
    sh "$BACKUP_POD_UID" \
    > "$DIR/forgejo.tar.gz.part" &&
    gzip -t "$DIR/forgejo.tar.gz.part" &&
    tar -tzf "$DIR/forgejo.tar.gz.part" > /tmp/forgejo.list &&
    grep -q '^app.ini$' /tmp/forgejo.list &&
    mv "$DIR/forgejo.tar.gz.part" "$DIR/forgejo.tar.gz"
}

dump_db() {
  if [ -z "${POSTGRES_POD:-}" ]; then
    return 0
  fi
  rm -f "$DIR/forgejo.dump.part"
  sh /scripts/run.sh exec forgejo.db.dump kubectl exec --namespace "$BACKUP_NAMESPACE" "$POSTGRES_POD" --container postgres -- sh -c \
    'export PGPASSWORD="$POSTGRES_PASSWORD"
     exec pg_dump --format=custom --no-password --username=kabiro --dbname=forgejo' \
    > "$DIR/forgejo.dump.part" &&
    sh /scripts/run.sh exec forgejo.db.validate kubectl exec --stdin --namespace "$BACKUP_NAMESPACE" "$POSTGRES_POD" --container postgres -- sh -c \
      'pg_restore --list > /dev/null
       status=$?
       cat > /dev/null || exit 1
       exit "$status"' < "$DIR/forgejo.dump.part" > /dev/null &&
    mv "$DIR/forgejo.dump.part" "$DIR/forgejo.dump"
}

dump() {
  dump_files && dump_db
}

step forgejo retry 3 dump
