#!/bin/sh
# Step 1 of the nightly backup of stuf (postgres:17-alpine, this folder at
# /job, the dump folder at /dumps): dump both databases, and delete dumps older
# than thirty days.
set -eu
umask 077
. /job/secrets.env
export PGPASSWORD PGHOST PGPORT PGUSER
now=$(date -u +%Y-%m-%d-%H%M)
for db in stuf freestuf; do
  pg_dump -Fc "$db" > "/dumps/$db-$now.dump.part"
  # A dump that cannot be listed cannot be restored.
  tables=$(pg_restore --list "/dumps/$db-$now.dump.part" | grep -c 'TABLE DATA')
  [ "$tables" -ge 8 ] || { echo "$db: only $tables tables in the dump"; exit 1; }
  mv "/dumps/$db-$now.dump.part" "/dumps/$db-$now.dump"
  echo "$db: $tables tables, $(wc -c < "/dumps/$db-$now.dump") bytes"
done
find /dumps -name '*.dump*' -mtime +30 -delete
