#!/bin/sh
# Step 2 (restic/restic, same folders): put tonight's dumps in the encrypted
# archive, and remove everything older than thirty days from it. The archive is
# encrypted here, before anything is sent.
set -eu
umask 077
. /job/secrets.env
export AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_DEFAULT_REGION RESTIC_REPOSITORY RESTIC_PASSWORD
rm -rf /tmp/tonight && mkdir -p /tmp/tonight
for db in stuf freestuf; do
  newest=$(ls -t /dumps/$db-*.dump | head -1)
  # An old dump means step 1 did not do its work.
  [ -n "$(find "$newest" -mmin -180)" ] || { echo "the newest dump, $newest, is not from this run"; exit 1; }
  cp "$newest" /tmp/tonight/
done
# Only start a new archive when there is none; any other error stops here.
restic cat config > /dev/null 2>&1 || restic init
restic backup --host stuf --tag nightly /tmp/tonight
restic forget --host stuf --group-by host --keep-within 30d --prune
restic check
rm -rf /tmp/tonight
echo "archived; snapshots now in the archive: $(restic snapshots --json | grep -o '"short_id"' | wc -l)"
