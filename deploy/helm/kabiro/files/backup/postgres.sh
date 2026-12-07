# shellcheck source=common.sh
. /scripts/common.sh
load_set

if [ -z "${POSTGRES_POD:-}" ]; then
  echo "WARNING: PostgreSQL is managed externally (postgres.enabled=false); skipping chart PostgreSQL dump." >&2
  : > "$DIR/postgres.skipped"
  exit 0
fi

# Use the existing pinned PostgreSQL Pod's tools, password and local socket. The runner needs
# no database password or PostgreSQL binaries. Only the archive streams onto the backup PVC.
dump() {
  rm -f "$DIR/postgres.dump.part"
  sh /scripts/run.sh exec postgres.dump kubectl exec --namespace "$BACKUP_NAMESPACE" "$POSTGRES_POD" --container postgres -- sh -c \
    'export PGPASSWORD="$POSTGRES_PASSWORD"
     exec pg_dump --format=custom --no-password --username=kabiro --dbname=kabiro' \
    > "$DIR/postgres.dump.part" &&
    # Listing reads only the archive header/TOC. Keep the remote stdin consumer alive
    # until all bytes arrive, or exec can wait forever after pg_restore has exited.
    # Drain even after a validation error, without replacing that error with cat's status.
    sh /scripts/run.sh exec postgres.validate kubectl exec --stdin --namespace "$BACKUP_NAMESPACE" "$POSTGRES_POD" --container postgres -- sh -c \
      'pg_restore --list > /dev/null
       status=$?
       cat > /dev/null || exit 1
       exit "$status"' < "$DIR/postgres.dump.part" > /dev/null &&
    mv "$DIR/postgres.dump.part" "$DIR/postgres.dump"
}

step postgres retry 5 dump

# A bulk delete with triggers disabled leaves rows whose parent is gone. pg_dump still writes them
# and pg_restore then cannot recreate the foreign key, so the set restores with errors. The set is
# kept, the Job warns, and postgres.orphans lists the constraints and row counts.
orphans() {
  rows="$(sh /scripts/run.sh exec postgres.orphans kubectl exec --stdin --namespace "$BACKUP_NAMESPACE" "$POSTGRES_POD" --container postgres -- sh -c \
    'export PGPASSWORD="$POSTGRES_PASSWORD"
     exec psql --no-password --username=kabiro --dbname=kabiro -X -At' \
    < /scripts/foreign-keys.sql)" || return "$?"
  printf '%s\n' "$rows" | awk -F'|' '$3 > 0'
}

rm -f "$DIR/postgres.orphans"
if [ -f "$DIR/postgres.ok" ]; then
  if found="$(orphans)"; then
    if [ -n "$found" ]; then
      printf '%s\n' "$found" > "$DIR/postgres.orphans"
      echo "WARNING: the database has rows without a parent row (see postgres.orphans); pg_restore will fail to recreate those foreign keys" >&2
    fi
  else
    rm -f "$DIR/postgres.ok"
    : > "$DIR/postgres.failed"
    echo "Backup step postgres failed: orphan check did not finish" >&2
  fi
fi
