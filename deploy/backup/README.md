# Nightly backup of stuf

Everything sync keeps is in two databases on the PostgreSQL server: `stuf`
(sync.stufapp.net) and `freestuf` (freesync.stufapp.net). Tasks are encrypted by
the users' devices, but device names, shared notes and payment references are
not, so the archive is encrypted too.

Two steps, each a container on ygg, with this folder at `/job` and the dump
folder at `/dumps`:

1. `dump.sh` in `postgres:17-alpine`: dump both databases, check that the dumps
   can be read, delete dumps older than thirty days.
2. `upload.sh` in `restic/restic`: put them in the encrypted archive, remove
   what is older than thirty days.

`secrets.env` lies next to the scripts and is never put in a repository:

    PGHOST= PGPORT= PGUSER= PGPASSWORD=
    AWS_ACCESS_KEY_ID= AWS_SECRET_ACCESS_KEY= AWS_DEFAULT_REGION=
    RESTIC_REPOSITORY= RESTIC_PASSWORD=

(one per line). **Without RESTIC_PASSWORD the archive cannot be read.** Keep a
copy somewhere that is neither the server nor the archive.

## Bringing it back

    docker run --rm -v <this folder>:/job -v /tmp/restore:/restore --entrypoint sh restic/restic \
      -c '. /job/secrets.env; export AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_DEFAULT_REGION RESTIC_REPOSITORY RESTIC_PASSWORD; restic restore latest --host stuf --target /restore'
    pg_restore -h <host> -U <user> -d <empty database> --no-owner --no-acl /tmp/restore/tmp/tonight/stuf-*.dump

Devices that have synced since the backup was taken have to run Settings >
Sync > Recover Sync, which sends what the server is missing.
