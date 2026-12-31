---

title: Run the container image
description: Run Grant from ghcr.io/grantgate/grant, check where an image came from, and pin one.
---

`ghcr.io/grantgate/grant` is built from the repository for `linux/amd64` and `linux/arm64`. Grant is pre-alpha
and has had no release, so the image has no version tags and no `latest`. There are two tags:

- `edge`: the image of `main`. It moves to a commit once that commit has passed CI, unless a newer one was
  merged meanwhile.
- `sha-<short>`: the image of one commit of `main`. Once written, it does not move.

`edge` is not a release. A newer one can change the database, which an older one may then not work with, so
back up `/data` (or Postgres) before you take it.

## Run it with Compose

Take `deploy/docker/compose.yaml` from the repository. Beside it, in `.env`, set `GRANT_BASE_URL`,
`GRANT_MASTER_KEY` (`openssl rand -base64 32` makes one) and one login provider. Keep a copy of the master key
apart from the data: without it the stored secrets cannot be read.

To change the master key, put the new one first and the old ones after it, comma separated. Stored secrets stay
readable and links in chat keep working. Everyone signs in again, and open invitation links stop working:
withdraw the open invitations and invite those people again.

```sh
docker compose --profile sqlite up -d
docker compose --profile sqlite logs   # holds the one-time setup link: open it, and share the log with nobody
```

`--profile postgres` runs Postgres beside Grant instead of SQLite. To take a newer `edge`:

```sh
docker compose --profile sqlite pull
docker compose --profile sqlite up -d
```

A server of a version before the limits on who may use a connection ignores them, so do not run one beside or
roll back to one after setting a limit.

## Or with docker run

The server writes to `/data` only, so the rest of the container can be read-only. Put the settings in a file
that you keep out of any repository, here `grant.env`.

```sh
docker run -d --name grant -p 8080:8080 --read-only --init --stop-timeout 35 \
    -v grant-data:/data --env-file grant.env ghcr.io/grantgate/grant:edge
```

It runs as the user `grant` (10001:10001), not as root, so a directory of the host mounted at `/data` must
belong to 10001. Told to stop, it gives requests and jobs under way 20 seconds and ends within 30, so Docker
is told to wait 35.

## Behind a reverse proxy

`GET /api/v1/events` tells a signed-in person what changes, in a response that stays open (server-sent
events). A proxy in front of Grant has to pass each piece on as it comes and leave the connection open: no
buffering or caching of that path, and a read timeout longer than 15 seconds, how often Grant sends something.
Grant sends `X-Accel-Buffering: no`, which nginx follows by itself. The dashboard's open pages follow changes
over this path: where events are held back or the connection is cut, they say they are not live and ask for
what is under way by themselves, and everything else works.

One server process holds 2000 such connections at most (`GRANT_SSE_MAX_CONNECTIONS`), and one person 10. With
Postgres, a replica hears what the others did through `LISTEN`, which a pooler in transaction mode (PgBouncer,
for one) does not carry: connect Grant to Postgres directly, or through a pooler in session mode.

## A volume from an earlier build

A build from a checkout ran as uid 1000 before Grant had a user of its own, and the server cannot open a
database that such a build left in `/data`. It stops at start and names each path it may not use. Give the
whole volume to the new user once:

```sh
docker compose --profile sqlite stop
docker compose --profile sqlite run --rm --user 0 grant-sqlite chown -R 10001:10001 /data
docker compose --profile sqlite up -d
# or, for a container started with `docker run`, once it is stopped:
docker run --rm --user 0 -v grant-data:/data ghcr.io/grantgate/grant:edge chown -R 10001:10001 /data
```

## Check where an image came from

The image behind a tag is an index of one image for each architecture. The index and both images have a
provenance attestation, signed for the workflow that built them. With the
[GitHub CLI](https://cli.github.com/), signed in:

```sh
gh attestation verify oci://ghcr.io/grantgate/grant:edge --repo grantgate/grant \
    --signer-workflow grantgate/grant/.github/workflows/publish-image.yml \
    --source-ref refs/heads/main --deny-self-hosted-runners
```

It fails for an image that this workflow did not build from `main`.

What an image holds is listed in an SBOM (SPDX 2.3), attested under the digest of that architecture's image,
not under the index. Ask for the digest of yours (`amd64` or `arm64`), then verify and save the list:

```sh
format='{{range .Manifest.Manifests}}{{if eq .Platform.Architecture "amd64"}}{{.Digest}}{{end}}{{end}}'
digest="$(docker buildx imagetools inspect ghcr.io/grantgate/grant:edge --format "$format")"
gh attestation verify "oci://ghcr.io/grantgate/grant@$digest" --repo grantgate/grant \
    --signer-workflow grantgate/grant/.github/workflows/publish-image.yml \
    --source-ref refs/heads/main --deny-self-hosted-runners \
    --predicate-type https://spdx.dev/Document/v2.3 \
    --format json --jq '.[0].verificationResult.statement.predicate' > sbom.spdx.json
```

## Pin a digest

A tag moves. To run the same image until you say otherwise, ask for the digest of `edge`, check that digest,
and then name it.

```sh
digest="$(docker buildx imagetools inspect ghcr.io/grantgate/grant:edge --format '{{.Manifest.Digest}}')"
gh attestation verify "oci://ghcr.io/grantgate/grant@$digest" --repo grantgate/grant \
    --signer-workflow grantgate/grant/.github/workflows/publish-image.yml \
    --source-ref refs/heads/main --deny-self-hosted-runners
echo "GRANT_IMAGE=ghcr.io/grantgate/grant@$digest"   # the line for .env
```

## Build it yourself

In a checkout, `compose.build.yaml` builds the image from the source and runs that instead:

```sh
cd deploy/docker
docker compose -f compose.yaml -f compose.build.yaml --profile sqlite up -d
```
