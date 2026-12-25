---

title: The older release route
description: Keep pipelines that send the older release bot's payload to POST /internal/release working.
---

`POST /internal/release` takes the payload the older release bot took, so a pipeline can move to Grant
without being rewritten first. It is off unless whoever runs Grant turns it on, and it will be removed in
version 0.5.

## Turn it on

Set `GRANT_LEGACY_SHIM_ORG` to the URL name of the one organization it serves, and restart.

Behind a proxy, set `GRANT_TRUST_PROXY` too. Grant then sees each caller's own address, and gives each public
address only a part of the room for request bodies, so that one stranger cannot keep the route busy for
everyone. Without it every request carries the proxy's address: a private one has no part of its own, which
leaves only the limit over all callers together, and a public one is a single part for everyone.

Then an owner of that organization (admins cannot) saves what the route needs, under
`/api/v1/legacy-release`. Both can also be set in Grant: open **Older release route** from the home page.

- **The shared secret** pipelines send, with `PUT /api/v1/legacy-release/secret` and `{"value": "…"}`: at
  least 32 characters, and it may be the one your pipelines already hold. It needs a
  [passkey confirmation](/passkeys/), and no answer, log or export shows it again.
- **Which project each repository belongs to**, and which field of each release type takes the artifact, with
  `PUT /api/v1/legacy-release`, sending as `If-Match` the `ETag` that `GET` answered. A save over a version
  that another owner has changed since is refused with 412:

    ```json
    { "repositories": { "acme/web": { "project": "web", "artifactField": { "web": "image" } } } }
    ```

    Each project must be published, and each release type a pipeline announces must accept releases from the
    API.

## `release-ready`

```sh
curl -fsS https://grant.acme.example/internal/release -H 'content-type: application/json' --data @payload.json
```

| Field         | Becomes                                                                                                                             |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `secret`      | checked against the organization's shared secret; nothing else is read until it matches                                             |
| `kind`        | `release-ready`                                                                                                                     |
| `repository`  | the project the repository is mapped to                                                                                             |
| `release_tag` | the release's tag; the project's tag patterns pick its release type                                                                 |
| `status`      | `success` makes a ready release; anything else a failed one                                                                         |
| `artifact`    | the field named for that release type. With no field that takes it, a good build is refused and a failed one is recorded without it |
| `commit_sha`  | the commit                                                                                                                          |
| `release_url` | the release's link, `https` only                                                                                                    |
| `authors`     | who wrote the release: `{ name, commits }` for each, `login` besides. No email address is kept                                      |
| `changes`     | what is in the release: a message for each. The first line of each is kept, with no email address                                   |
| `run_url`     | the link to the build log, `https` only                                                                                             |

A failed build is recorded even when part of the payload cannot be used. Left out, with a line in the server
log, are: an `artifact` with no field that can hold it; a `release_url` that is not a usable `https` link; an
`artifact`, `release_url` or `run_url` that is not text of at most 2,000 characters; `changes` or `authors`
that are not a list; and any value a field cannot hold (such as a `status` that a choice field has no option
for). It is still not taken, so a ready release stays ready, for:

- a `commit_sha` that is not a commit SHA, or not text of at most 100 characters;
- a release type that takes no re-announcements, when the failure is for another commit.

A good build is refused for any of these.

A `run_url` that is not a usable `https` link, or that has a user name or password in it, is left out of a
good build too.

A field of the release type may also read `tag`, `commit`, `url`, `status` and `authors`, as from the API. It
does not read `changes` or `buildUrl` here, though the release keeps both: the run's link is another on every
run, so a field of it would make each re-run another build, or have it refused. A release that waits for a
required field is answered `"ok": false`, naming what it waits for, and its card comes when an announcement
sends it. Of `changes`, the first 5,000 sent are read.

The card lists `changes` in the order they are sent, and `authors` with the most commits first. A list that is
empty, or holds nothing that can be kept, changes nothing. A different list for the same commit of a release
already built is a new build, as another field value is, on a release type that takes re-announcements: runs
of the release that have not started expire. The first list a release is told is added without a new build.
Where the type takes no re-announcements, a release keeps the lists it has, and the rest of the announcement
is taken.

A re-run of a pipeline for the same commit can compute another list of changes: `git log <last tag>..HEAD`
says something else once the release's own tag exists. Leave `changes` out on a re-run: the release keeps the
list it has.

As with the older bot, every announcement that is taken posts a new card, one with nothing new included, in
each channel the release is routed to. A card shows the release as it is when it is posted, so two
announcements close together with different results can show the later one twice. What happens to the release
later goes to the newest card. A tag that a newer release has replaced gets none.

`deploy-result` is not taken yet.

## Answers

A pipeline must read the body: an announcement that was not taken is answered `200` with `"ok": false`.

| Status | Body                                                                                                                                                                                    |
| ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 200    | `{"ok":true,"posted":"card"}` or `{"ok":true,"posted":"failure"}`: written, and its card queued                                                                                         |
| 200    | `{"ok":true,"posted":"none"}`: written, with no card: a newer release has replaced this tag                                                                                             |
| 200    | `{"ok":false,"error":"…"}`: why it was not taken                                                                                                                                        |
| 400    | `{"ok":false,"error":"invalid json"}`                                                                                                                                                   |
| 401    | `{"ok":false,"error":"unauthorized"}`                                                                                                                                                   |
| 404    | `{"error":"not found"}`: the route is off                                                                                                                                               |
| 408    | `{"ok":false,"error":"the body did not arrive in time"}`: it took over 10 seconds                                                                                                       |
| 413    | `{"ok":false,"error":"body too large"}`: over 512 KB                                                                                                                                    |
| 429    | `{"ok":false,"error":"too many requests"}`: over 30 announcements of a project a minute, or an address that keeps sending requests that are refused. The right secret is still checked. |
| 503    | `{"ok":false,"error":"busy, try again"}`: too many request bodies are being read at once, or the release kept being written by others. Send it again.                                   |
