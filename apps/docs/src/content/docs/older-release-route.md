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
`/api/v1/legacy-release`. Both can also be set in Grant: open **Older release route** from the Organizations page.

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

The `artifact` has to be a value its field takes. A field of type image reference takes a name in lowercase
with a tag, a digest or both, such as `registry.example.com/acme/web:v1.4.2`, `acme/web:v1.4.2` or
`acme/web@sha256:` followed by 64 hexadecimal digits. A version alone such as `v1.4.2`, a name with no tag
or digest, and capital letters in the repository name are refused. **A refused value refuses the whole
announcement of a good build**: there is no release and no card, so check what your pipeline sends.

A failed build is recorded even when part of the payload cannot be used. Left out, with a line in the server
log, are: an `artifact` with no field that can hold it; a `release_url` that is not a usable `https` link; an
`artifact`, `release_url` or `run_url` that is not text of at most 2,000 characters; `changes` or `authors`
that are not a list; and any value a field cannot hold (such as a `status` that a choice field has no option
for). It is still not taken, so a ready release stays ready, for:

- a `commit_sha` that is not a commit SHA, or not text of at most 100 characters;
- a release type that takes no re-announcements, when the failure is for another commit.

A good build is refused for any of these.

An archived project takes no announcement, of a good build or a failed one. `deploy-result` still records how a
deploy that was already sent ended.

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

## `deploy-result`

A pipeline reports how a deploy went. The release must be in Grant already: announce it first.

| Field          | Becomes                                                                     |
| -------------- | --------------------------------------------------------------------------- |
| `repository`   | the project the repository is mapped to                                     |
| `release_tag`  | the release whose run is reported                                           |
| `status`       | `success`, `failure` or `cancelled`: how the deploy went                    |
| `requested_by` | who asked for the deploy, kept with the result. No email address is kept    |
| `run_url`      | the pipeline run, compared with each run's address: see below               |
| `result_title` | the first line of the result's note                                         |
| `result_note`  | the rest of it                                                              |
| `action`       | if sent, only a run of this action, by id or label, can be the one reported |
| `environment`  | the same for the environment, by id or name                                 |

`action` and `environment` must be text; spaces around them are dropped. `run_url` is kept as a link when it
is an `http` or `https` address with no user name or password in it, and no white space, angle bracket, double
quote or hidden character.

### Which run it goes to

The old payload names no run, and pipelines move to Grant one at a time, so a deploy that Grant did not start
can report while a run of the same release is open. Grant takes a run only where nothing else can be meant.
It looks at the runs of the release that it sent, and at checklists being worked through. A run could be meant
while it is open. Two others count too, though no report ends them:

- a checklist being worked through, which takes no report;
- a run that ended within the last 15 minutes and has had no report: none on this route, and its own run
  token did not end it. The report may be its own, come late. A run whose dispatch the provider refused never
  started and does not count.

A run that Grant has given up on (timed out, or never found after dispatch) is open for 15 minutes, and longer
only where a report can still end it: a `callback` run on an environment that is not protected.

The rules, in order:

1. The run whose address is `run_url`, when no other run has that address. A trailing slash, the case of the
   host name and a GitHub attempt (`/attempts/2`) make no difference; anything else does.
2. With a `run_url` that several runs have, such as the page of a job: the one of them that could be meant,
   when just one could. Such an address does not say which run is meant.
3. With no `run_url`: the only run that could be meant.
4. With a `run_url` that is no run's: the only run that could be meant, and only when what runs it gives no
   address at all (an HTTP action that answered without one). A GitHub run whose address Grant does not have
   yet is not taken.

Rules 2 to 4 take no checklist. A run they take that has just ended is noted, so that, say, `cancelled` for a
run that was just cancelled lands on it and the next report on the next run.

With a run that just ended beside an open one, neither is taken. That holds for later reports too, until
the 15 minutes are over, as a result kept in the release's history does not say whose it was. Send `run_url`
to avoid this.

`action` and `environment`, when sent, rule runs out first. A `run_url` that is the address only of runs they
rule out goes to no other run.

Otherwise the result is kept in the release's history, as a result with no run, and no run changes. The server
log says when two runs fit, when none of the runs that share an address can take it, when a run might have
been meant or was ruled out, and every time a run is taken by rule 2, 3 or 4.

### What it does to the run

As `grant run finish` does, with less trust: the secret is held by pipelines, not by one run.

- It ends a run only when the action takes its result from its workflow (result mode `callback`). Otherwise
  it is noted on the run: how the run went comes from the provider, or from the person who finishes it.
- On a protected environment only rule 1 ends a run. One taken by rule 2, 3 or 4 is noted only.
- A run whose configuration Grant can no longer read is noted only.
- A run that has ended keeps its result, and a report taken for it is added to its history, for 15 minutes
  after it ended. Later, or past the life of the run's token (an hour after its time limit), it is kept in the
  release's history.
- The same report sent again adds nothing. Where its `run_url` is the address of exactly one run, that holds
  for good. Otherwise (no `run_url`, one that several runs have, or one that no run has) it holds for 15
  minutes, since another deploy of the release can send the very same words: after that it is a new report. So
  a late retry of a report that names no run is recorded a second time. A run opened within those minutes is
  not ended by it, and the server log names the run.
- A report that arrived before Grant knew its run's address was kept in the release's history. Sent again once
  Grant knows the address, it goes to the run.

Anyone who holds the secret can therefore end an open run of the mapped projects whose result mode is
`callback`, as succeeded, failed or cancelled; on a protected environment they need the run's address as well,
which whoever can read the pipeline's runs has. An address that all runs share, such as the page of a job, is
no such proof: while only one run of a release has it, a report with it ends that run, protected or not. Once
a pipeline has moved, let it report with its run token (`grant run finish`) and change the secret.

### Give each run its own address

A shared address ends no run on a protected environment, and no run at all while two that have it could be
meant. So let each run have its own: the `runRef.urlPointer` of an HTTP action should point at the build in the answer,
not at the page of the job. Where a run cannot have one, let a person finish it, by giving the action the
result mode `manual`. A person cannot finish a `callback` run: one that was only noted stays open until the
pipeline reports with its run token, or its time runs out.

### What the cards say

A run that a report ends gets its finished card like any other. Its finished card, and a new message of how it
ended, show the report's `result_title` and `result_note` where their template reads `result.title` and
`result.note`, as the built-in one does. They stand in place of the action's `result.titles` and `result.note`;
one that is absent or empty leaves the action's. They are shown as text, never as a template, the title on one
line, and cut to 150 and 500 characters. The status, the buttons and who asked for the run stay Grant's own.

- Only a report kept on the run counts: one that ended it or was noted on it, as where the run's provider ends
  it. A result kept on a release posts no card.
- Only a report of how the run did end counts. The words of one that says `success` of a run that failed are
  not shown.
- The last such report counts. One that arrives after the card is out changes that card in place, where it can
  be edited and still shows how this run ended. Nothing is posted for it.

Anyone who holds the secret can therefore put text on the finished card of a run that a report can be about,
on a protected environment too.

## Answers

A pipeline must read the body: what was not taken is answered `200` with `"ok": false`.

| Status | Body                                                                                                                                                                                                         |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 200    | `{"ok":true,"posted":"card"}` or `{"ok":true,"posted":"failure"}`: written, and its card queued                                                                                                              |
| 200    | `{"ok":true,"posted":"none"}`: written, with no card: a newer release has replaced this tag                                                                                                                  |
| 200    | `{"ok":true}`: a deploy result was recorded, now or before                                                                                                                                                   |
| 200    | `{"ok":false,"error":"…"}`: why it was not taken                                                                                                                                                             |
| 400    | `{"ok":false,"error":"invalid json"}`                                                                                                                                                                        |
| 401    | `{"ok":false,"error":"unauthorized"}`                                                                                                                                                                        |
| 404    | `{"error":"not found"}`: the route is off                                                                                                                                                                    |
| 408    | `{"ok":false,"error":"the body did not arrive in time"}`: it took over 10 seconds                                                                                                                            |
| 413    | `{"ok":false,"error":"body too large"}`: over 512 KB                                                                                                                                                         |
| 429    | `{"ok":false,"error":"too many requests"}`: over 30 announcements or 30 deploy results of a project a minute, or an address that keeps sending requests that are refused. The right secret is still checked. |
| 503    | `{"ok":false,"error":"busy, try again"}`: too many request bodies are being read at once, or the release or run kept being written by others. Send it again.                                                 |

## Where it may differ from the older bot

Three points are not settled by what the bot's callers see, and were chosen without its source:

1. The order of the checks: the secret, then `kind`, then the repository, then the tag.
2. The expected tag patterns are joined with the word "or", as in `v* or web-*`.
3. An unexpected failure answers `internal error; see the server log`.
