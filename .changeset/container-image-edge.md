---
'@grantgate/server': patch
---

The container image now runs with a read-only root file system: SQLite keeps its temporary files on `/data`,
where it failed on a large sort before. Its health check follows `GRANT_PORT`, and it no longer holds the
server's sources and tests or a package manager.

It also runs as a user of its own, `grant` (10001:10001), where it ran as `node` (1000). A `/data` volume made
by an earlier build from a checkout belongs to 1000, and the server cannot open its database there. Give the
volume to the new user once, with the server stopped:

```sh
docker compose --profile sqlite stop
docker compose --profile sqlite run --rm --user 0 grant-sqlite chown -R 10001:10001 /data
```

Then start the new image (with `up -d --build` for one built from a checkout). For a container started with
`docker run`, the same is `docker run --rm --user 0 -v <volume>:/data <image> chown -R 10001:10001 /data`. A
directory of the host mounted at `/data` needs that owner too.
