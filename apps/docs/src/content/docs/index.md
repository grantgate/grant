---

title: Grant
description: A self-hosted dashboard for managing releases and deploys on top of your existing CI.
---

Grant is a pre-alpha, self-hosted dashboard for managing releases and deploys on top of your existing CI.

## What works today

- Set up an instance, sign in, and create projects. Edit, validate, publish, and approve project configuration.
  Browse published and superseded revisions from the Configuration page. Opening a revision document
  requires configuration permission in the project and does not modify the draft. A builder or project admin of
  a project edits, publishes and exports its configuration in the dashboard, whatever their role in the
  organization.
- Start from a template that ships with Grant, over the API: `GET /api/v1/templates` lists them and
  `GET /api/v1/templates/{id}` gives one as an export, to check and import as any other. They are a container
  web app, a static site and an Expo mobile app, which start GitHub workflows, and a manual release
  checklist, which needs no connection. Both routes ask for what importing does: the permissions to create a
  project and to configure it.
- Read a project with `GET /api/v1/projects/{project}`, by its slug or id. `PATCH` it with `{"name": "…"}`
  to rename one that has published nothing: it needs the permission to configure the project, and the slug
  stays. Once published, the name is `project.name` of the configuration: change it in the draft and publish.
- Archive a project from its Configuration page, and restore it from the note on any of its pages, or with
  `PATCH /api/v1/projects/{project}` and `{"archived": true}` or `false`. An archived project starts nothing new: it takes no announcements, no run can be started or approved
  in it, a queued run is not sent, and its new cards have no buttons and recommend nothing. What was already
  sent still runs to its end and says so: its reports, checklist ticks, finishing, cancelling and rejecting all
  work. Nothing is deleted and the slug stays. The configuration can still be edited and published: publishing
  starts nothing while the project is archived. Cards posted before keep their buttons until they next change;
  pressing one says that the project is archived. Restoring draws again the cards written while it was
  archived, so that they offer their actions once more: the cards Grant edits in place, not those of channels
  that hear each change as a reply or a new message.
- A release type's detection sources say where its releases may come from. Two work today: `api`, for CI that
  announces over the API, and `manual`, for creating one by hand. `scm_tag`,
  `scm_release` and `ci_run` can be configured and published, but Grant detects no release from them yet, and
  it does not read `matching.paths`: validating and publishing warn of each. They warn too of an `api` or
  `manual` source that has a `source` or a `workflow`, which never matches; its `conclusion` is not read
  either, without a warning. `enrich` does nothing yet, and there is no warning for it: a release has the
  authors and changes that CI sends.
- Try an action before you run it, over the API: see [trying an action](#trying-an-action).
- Try tag patterns before you publish them with `POST /api/v1/projects/{project}/release-types/test` and
  `{"tags": ["v1.2.3"]}`, up to 50 tags. For each it says which release type would take the tag, the version and
  captures read from it, and why the others would not, by the rules an announcement follows. It tests the draft,
  or with `"config": "published"` what is published. Add `"ref"` or `"source"` to test a branch or a detection
  source; without `source` it asks as an announcement over the API or CLI does. For a source that nothing
  sends today, the answer has a `warning` that says so. A `conclusion` of `api` or `manual` is left out, as
  no sender says one. It stores nothing.
  Matching that takes more than 5 seconds in one request is stopped: shorten the slow pattern, or send fewer tags.
  A server process runs one test at a time, and takes 30 a minute from a person. A draft whose tag, branch and
  version patterns are over the limit on patterns (`CFG-409`) gets 422 with that error, and no tag
  is tested; `"config": "published"` still works.
- Try the draft's rules over the API with `POST /api/v1/projects/{project}/rules/test`, if you can configure
  the project. `{}` tries the open draft; `{"document": {…}}` tries one as it is written, saved or not. For
  the latest 10 releases of the types the rules apply to (or of `"releaseTypes"`), and for a `"sample":
  {"tag": "v1.2.3"}`, each rule says where it `matched`, was `not_matched` or was `not_judged` and why, and
  `recommended` names the action each environment would recommend, and `places` says for each which actions
  have a button there, whose recommendation it is, and why the others came to nothing. It judges as release
  pages do and stores nothing. A request judges releases until they have taken what one may: the rest have `"rules": null`. One
  test runs at a time, and a person may send 30 a minute. Beside the releases, `rules` says for each rule what
  publishing would find wrong in its condition and reason; with `"releaseTypes": []` and no sample that is all it
  does.
- See what a project still needs before its buttons work with `GET /api/v1/projects/{project}/setup-checklist`,
  if you can configure it. From the draft (or what is published where there is none), the connections, the
  members and the releases, each step is `done`, `not_done` or `not_known`. A step is not done where
  publishing would refuse what it is about. A person may read it 30 times a minute; checking it after a change
  counts as one of their 15 checks a minute, and with none left those steps are `not_known`. `?check=workflow`
  also reads the GitHub workflow files, waiting at most 5 seconds for them, and leaves some of a connection's
  reads to the lists you choose from.
- What a front page needs, a route for each block: `GET /api/v1/overview/running` gives the runs queued or
  running now, at most 50, and `GET /api/v1/overview/environments` each project’s published environments, a
  page of projects at a time, with the last successful run’s release and the newest run in each.
- See what waits for you with `GET /api/v1/overview/needs-you`, the longest waiting first and at most 50: runs
  you may approve and did not ask for, configuration changes you may approve, runs you may finish by hand, and
  your own that were recorded as failed in the last 24 hours, or are not finished by hand and have not been
  heard of for 15 minutes. `more` is true where the list is not whole.
- Get the workflow to add to a repository with `GET /api/v1/projects/{project}/actions/{actionId}/snippet`, from
  the draft or with `?config=published`. It holds the names of the action's inputs and no value or secret.
  Only actions that start a GitHub Actions workflow have one. It has a step that reports the result only where
  the action's result mode is `callback` and it sends `grant_context`. That step uses `curl`; `npx @grantgate/cli`
  can take its place only once the CLI is published.
- Try the draft's buttons on a real release with `GET /api/v1/releases/{releaseId}/actions?config=draft`, if
  you can configure the project. Each button is judged by the draft, with the locks, reruns and last successful
  runs as they are now, and `draftVersion` says which save was judged. `blocked` is what the configuration,
  the calendar, the rules and other runs refuse everyone with, and `blockedForYou` why you yourself could not
  press it. It starts and sends nothing. A draft over the limit on patterns gets 422 with `CFG-409`; for any
  other error that would stop publishing, validate the draft. Judging a draft counts with your other checks of
  a configuration, 15 a minute. The judgement is kept for each release for up to ten seconds, less where a
  calendar policy changes sooner, and until the draft or the release changes: reading it then counts nothing.
- Take an older configuration back with `POST /api/v1/projects/{project}/config/revisions/{revisionId}/restore-draft`
  and `{"baseRevisionId": "…"}`, the published revision you read. It opens the old document as the draft and
  publishes nothing: publishing it is checked and approved like any other. A draft that is already open is not
  overwritten. The project keeps its current slug, and the answer says so in `slugKept` when the old document
  had another.
- Read what the organization holds every configuration to with
  `GET /api/v1/projects/{project}/config/guardrails`: the fewest approvals on a protected environment, whether
  people may approve their own runs there, and whether a change to what protects one waits for another person.
  These are Grant's own until organizations can set them.
- See what publishing the draft would change with `GET /api/v1/projects/{project}/config/diff`. `from` and `to`
  take `published`, `draft` or the revisionId of a published or superseded revision. Each change names its
  field by path, such as `actions[ship].label`. It needs the permission to configure the project.
- Validating and publishing refuse a regex or a glob that cannot be read (`CFG-306`), and name its field: a tag
  pattern, `branches`, `paths`, a regex version pattern, the pattern of issue keys or the pattern of an input.
  Patterns are RE2: no lookahead, lookbehind or backreference, and at most 512 characters, which for a glob are
  counted on the regex it makes. A version pattern also needs a group that RE2 reads as `major` or `value`.
  Checking an import only warns of these, and the draft it makes has to correct them before it is published.
  An input's value is searched by its pattern when a run is started, as part of what that start may take: a
  large repetition over a long value can be refused then, and a shorter one asked for.
- The distinct patterns of a configuration, those in conditions too, may only be so many and so large together
  (`CFG-409`). There is room for some 900 globs or short regexes, and fewer regexes that are long, repeat much,
  as with `{1000}`, or fold case with `(?i)`: about 80 of 90 characters that do. A long input default that a
  large pattern has to search counts too. The answer is told from the draft alone, so the same draft gets the
  same one every time. Validating and publishing refuse a draft over the limit and name the first field found
  over it; fields after that are not judged, and neither may be some before it in the document, as conditions
  are read before the patterns of release types and inputs. Checking an import only warns, and what is
  published already runs as it did.
- Validating and publishing refuse what this version cannot run (`CFG-506`), and name its field: an action whose
  executor is not `github.workflow_dispatch`, `http.request` or `manual.checklist`, an input of type `release`,
  `environment`, `user` or `secret`, options loaded from a URL (`options.remote`), and a list of who may run
  an action, or approve one, that names only teams. The schema takes all of these, as they are planned. Where
  some runs can still work it is a warning to acknowledge instead: of an input that has a `visibleWhen`, and of
  approvers where an approval is not always asked for. Checking an import only warns, and what is published
  already runs as it did.
- A required `select` or `multiselect` that lists no options is refused too (`CFG-102`), as no run that shows it
  can answer it. Where it has a `visibleWhen`, or is optional, it is a warning to acknowledge. Checking an
  import only warns, and what is published already runs as it did.
- Validating and publishing warn of a result title or note that reads a name the card of an ended run does not
  hold (`CFG-717`): a misspelling, an input (`inputs.ticket`), a fact Grant does not record there, a field or
  variable the project does not have, or one that only some of the action’s releases have. The text still
  renders: a missing or null name is empty or its `default` filter’s words, while a list or map Grant does not
  record yet is there as `[]` or a map, which a `default` filter does not fill. The warning says what may be
  written instead. Like every warning, it is acknowledged, not refused.
- They warn too of a variable the project does not have where a card, the link of an issue, what an input starts
  with or where its options are loaded from reads one (`CFG-718`). It is only ever a warning, so what was
  published with one keeps running.
- Validating, publishing and approving warn where a protected environment would newly be sent a value the
  project keeps of its own (`CFG-719`): an action that can reach it reads the name through a connection, and
  the published configuration did not protect that name there. The warning says who set the value, when, and
  its fingerprint. An account chooses its own name, so who may manage access to the project is told the
  account's email address too. It is confirmed apart from the other warnings: the dashboard lists it above them with a tick
  of its own, and publishing and approving over the API take `confirmProductionValues`, the code given with
  those warnings. Without it, or once what would be sent has changed, the answer is
  `422 config.unconfirmed_values`. `acknowledgeWarnings` is asked for the other warnings only.
- A project can keep [webhook URLs of its own](/connectors/google-chat/#webhook-urls) for its channels. Those
  three warn of a webhook channel that neither the project nor the channel's connection keeps a URL for
  (`CFG-720`), and one that would newly post to a project's URL while an environment is protected is confirmed
  as above (`CFG-719`).
- A connection can be [limited](/connections/) to some projects, or to sending only to protected
  environments. Validating, publishing and approving refuse a configuration that newly names a connection the
  project may not use
  (`CFG-215`), or gives an action with no protected environment one that sends only to those (`CFG-216`); only
  an owner or admin of the organization can change a connection's limits. Where the published configuration
  already does the same, it is a warning to acknowledge, so that other changes can still go out; nothing is
  sent through the connection there either way. An action with some protected environments and some not is
  warned of too. A new project cannot be imported with a connection that is limited to some projects.
- Publishing also warns when the members there are cannot use an action: nobody may run it (`CFG-700`), or
  fewer members can approve a run than it needs (`CFG-713`), not counting who asks for it unless they may
  approve their own run. Both count members by their roles and verified emails as they are at that moment,
  and teams are not supported yet.
  An approval asked for only by a rule, or outside business hours (`outside: require_approval`), is not
  counted. Like every warning, they are read and acknowledged, not fixed first.
- Publishing or approving a configuration change that can affect a protected environment needs a
  [passkey confirmation](/passkeys/) from the last 5 minutes. Otherwise Grant answers `403` and changes nothing:
  `auth.step_up_required` (confirm and send the same request), `auth.passkey_required` (add a passkey first) or
  `auth.passkey_unavailable` (this server cannot take passkeys). Saving, submitting, rejecting, discarding and
  restoring a draft need none.
- Connect a GitHub App, Google Chat or an [HTTP endpoint](/connectors/http/) and test the connection.
  Background jobs check enabled, testable connections about every 15 minutes.
- Testing a Google Chat connection says what audience the Chat API configuration must give, which spaces the app
  is in, and, of the channels of published projects that are not archived, whether the app is in each space they
  send to and whether each webhook secret they name, the project's own or the connection's, holds a webhook
  URL. A test checks at most 50 spaces and
  webhooks, and later ones take the rest; it reads at most 500 channels. A space that a slow Google Chat left no
  time for is reported as not checked.
- Create CI tokens, announce releases from CI, and browse releases in the dashboard. Background jobs send
  cards to the Google Chat channels each project routes the event to, using the release's status at processing
  time. Only ready and failed statuses send cards, so intermediate states can be skipped. Only app channels
  support in-place edits; incoming webhooks reply in a thread or post a new message.
- Create a release without CI, from the dashboard or the API: see
  [releases made by hand](#releases-made-by-hand).
- See [runs in chat](/run-cards/): a run that waits for approval has a card of its own, and a run that is sent
  shows its start and end on its release's card.
- Run an action on [GitHub Actions](/connectors/github/), as an [HTTP request](/connectors/http/) or as a
  manual checklist, from the release's page in the dashboard, which also lists the release's runs. The ready
  card of a release has a button for each action that can be run for it too, in the channels a Google Chat app
  posts to; pressing one answers privately with a link to confirm in Grant. A webhook channel's card has no
  buttons, as a press cannot come back from it, and neither has the card of a connection without a signer, as
  Grant could not check a press.
- Grant or revoke project roles over HTTP, including grants that expire after up to 30 days. Granting
  `project_admin` needs a [passkey confirmation](/passkeys/).
- Have your editor check a project configuration as you write it, against its
  [JSON Schema](#editing-with-the-json-schema).
- Read the HTTP API of your instance in a browser at `/api/docs`, or as OpenAPI 3.1 at
  `GET /api/v1/openapi.json`, with the error codes of each operation.
- Approve a run awaiting approval with `POST /api/v1/runs/{runId}/approve` and an optional `{"comment": "…"}`,
  or reject it with `POST /api/v1/runs/{runId}/reject` and a required one (1 to 2000 characters), as an eligible
  approver with a signed-in session and an `Origin` matching the Grant instance. The approval that reaches the
  quorum queues the run. It is refused if the action is not available for the release's current status, if the
  action's rerun policy no longer allows the run, during a freeze, and outside business hours unless their policy
  is `require_approval`; approvals short of the quorum and rejections are still recorded. One rejection closes the
  run and releases its lock. Protected environments and step-up guards require a [passkey confirmation](/passkeys/) to approve or to reject.
- Submit an action request using `POST /api/v1/runs` with a signed-in session, an `Origin` matching the Grant
  instance, and a UUID `Idempotency-Key`. A CI token cannot start a run yet: announce the release with it, and
  have a person press the button. Grant checks the current release and configuration, permissions,
  action rules, and inputs. New requests that require approval also need enough eligible approvers. Run allowlists
  support roles and verified email addresses, not team membership.
  For new runs, Grant verifies the published revision document against its stored hash before admission.
  At the write it compares the stored hash to the verified value without hashing the document again.
  A new run is saved only while the session is still live in the organization and, when step-up is required,
  still fresh: a session that ends or changes organization during the request gets `409 auth.session_changed`
  and no run. If something the save needs stays busy, Grant tries three times and then returns
  `503 run.access_unavailable` without creating a run; send the same request with the same idempotency key again.
  If the database's clock is behind the server's and has not reached the start of a new sign-in, starting,
  approving, rejecting, cancelling, ticking or finishing a run returns `503 auth.clock_skew`: try again in a
  few seconds, and synchronise the two clocks.
  If Grant finds an authorized replay before checking a new request, it returns the existing run without
  repeating these checks.
  Freeze windows, freeze dates and business hours are enforced when a run is requested, by the database's clock.
  Recurring freezes and business hours use their own time zone, else the project's, else UTC when the project
  sets none; freeze dates carry their own offset.
  A freeze returns `423 run.freeze_active` with its reason and end time, whatever `freezeBehavior` or
  `guards.freeze` say, because break-glass is not available yet. Outside business hours, `block` and
  `break_glass` return `423 run.freeze_active` with neither, and `require_approval` admits the run with at least
  one approval required. A calendar that cannot be evaluated returns `409 run.policy_unavailable`. If the
  calendar answer stops holding before the run is saved, Grant checks the request again, and after three
  attempts returns `503 run.outside_window` without creating a run.

## Editing with the JSON Schema

An editor that knows the JSON Schema of a file completes its fields and marks what does not fit. Every instance
serves the schema of a project configuration at `GET /api/v1/schema/project-config.json`, with no sign-in, and
this site holds it as a file at [`/schema/project-config.v1.json`](/schema/project-config.v1.json), where `v1`
is the `schemaVersion` of the documents it describes. Point your editor at your instance's, which matches the
version you run.

A `$schema` key in the document itself is refused, so map your files to the schema in the editor's settings. In
VS Code, in `.vscode/settings.json`, with your instance's address:

```json
{
    "json.schemas": [
        {
            "fileMatch": ["/grant/*.json"],
            "url": "https://grant.example.com/api/v1/schema/project-config.json"
        }
    ]
}
```

VS Code downloads an address that `json.schemas` lists, in a workspace you trust. If it still says the location
is untrusted, add the address to `json.schemaDownload.trustedDomains`.

The schema describes the configuration document itself, as the Configuration page shows it. An export file holds
that document under `document`, so do not map export files to it.

A document that fits the schema may still be refused at publish. The schema does not check that ids are unique
or that a reference names something, rules across fields, patterns, time zones, expressions, templates, card
blocks, connections, the size limit or whether this version can run what it says. Two things check more before
you publish:

- **Check** on the Configuration page, or `POST /api/v1/projects/{project}/config/validate` with
  `{"document": …}`, signed in as someone who may configure the project. The server checks the document as
  publishing would. A server process takes 15 a minute from a person of these calls, counted together: this
  one, publishing, approving, [trying a draft](#trying-an-action), exporting, and checking or importing an
  export. Past that it answers 429 with `Retry-After`.
- `grant project validate <file>`, where you have built the CLI from source. It needs no server and reads a
  document or an export file. It checks the shape, unique ids, references between ids, time zones and the size
  limit, but no expression, template, card block, connection, connector's action settings, organization policy,
  what this version cannot run (`CFG-506`) or whether a `select` or `multiselect` has options (`CFG-102`).

## Releases made by hand

Let CI announce your releases wherever it can, over the API, or with `grant release announce` where you have
built the CLI: an announcement sends the commit, authors, changes and build status, and keeps them up to date as
the build goes. Create a release by hand when CI cannot: for something built outside CI, to try a release type,
or for a tag CI never announced.

**Create release** on a project's releases page asks for what the release type asks for. It is offered when you
may create releases in the project, a published release type's detection has the source `manual`, and the
project is not archived. If no answer comes back, send the same again: that is safe.

The same can be sent signed in, with `POST /api/v1/projects/{project}/releases` and `{"tag": "v1.2.3"}`,
optionally with `type`, `commit`, `ref`, `url` and `fields` (each by its key), and an `Origin` matching the Grant
instance. A release made by hand is only ever created. For one that is there, only the values sent are
compared: where it is ready, or superseded, and they all agree, the tag alone too, the answer is `unchanged`.
Anything else answers `409 release.exists`, which names the release's status: one that CI reports as building
or failed is CI's to decide. A release still building because a required field was missing takes what it lacks
from a later send, never replacing a value, until CI announces it. Where a release type takes `api` too and
refuses re-announcements, a release made by hand first makes CI's later announce of that tag with another commit
or fields fail: tag a new version for CI to announce.

## Trying an action

A dry run says what an action would do for a release, without doing it. Use it while you set an action up, after
you change a template, a rule, an input or a connection, and before you publish a draft. It is over the API only
for now: the dashboard has no screen for it.

You need:

- permission to configure the project, which the builder role gives;
- the dashboard open in your browser, signed in: the call is made from there, so your session goes along with
  it and you never handle it;
- the action's id, and either the id of a release of the project or a tag to make one up from.

On a page of the dashboard, open the browser's developer console and run this, with your project for `web`,
your action for `deploy`, your environment for `staging` and a tag your project takes for `v1.2.3`. Leave
`environment` out for an action that runs without one.

```js
const answer = await fetch('/api/v1/projects/web/actions/deploy/dry-run', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sample: { tag: 'v1.2.3' }, environment: 'staging' })
})
await answer.json()
```

If you belong to several organizations, the call goes to the one your session is in, which the Organizations page
marks "working here".

Send `release`, as `{"id": "…"}`, or `sample`: a `tag`, and optionally `type`, `commit` and `fields`, by key.
Give `fields` for what the release type requires and has no default for: without them the sample is refused, or
is judged as a building release. A sample is judged by the types' tag patterns, versions and fields, not by
their branches or detection sources, so it may be taken where CI's announcement is refused. It is kept nowhere,
and one that is not right is refused with the reason, such as a tag that no type or two types take, or a value
of the wrong kind. Add the `environment`, `inputs` and `reason` you would start the run with. It reads the open
draft, or what is published where there is none; `"config": "published"` asks of the published configuration.
A draft over the limit on patterns (`CFG-409`) is answered with 422 and that error, and nothing of it is tried.

Read the answer's `checks` first. They say what would happen to you, so someone with other roles can get others.
Each has an `outcome` and a `message` that says why:

- `passes`: nothing in the way of what that check looks at.
- `blocks`: the start, the send or publishing the draft would be refused.
- `asks`: a start would ask for this first, such as a confirmation, a reason, a passkey or approvals.
- `warns` and `recommends`: what your rules say of the action.
- `not_judged`: it could not be judged, such as the rerun rule for a sample.

`request` is what the action would send: method, URL, headers and body (only the start of a long one), with
`••••` where a secret or a credential goes, or the instructions and items of a checklist. Where it is `null`,
`requestError` says why. With `includeGrantContext`, the `x-grant-context` header is encoded text with `••••`
inside it, not a token, and the answer shows it decoded as `grantContext`. `secrets` lists those the action's
own settings name and whether the project or the connection keeps each (none for GitHub); what the connection itself needs, such as GitHub's
private key, is judged by the `connection` check. `notes` says what else to know, such as which values are
stand-ins.

Nothing is written or sent: no secret is opened, no provider is asked and no name is looked up. It cannot tell
you:

- whether the provider takes the request: that the credentials work, that the workflow or endpoint is there,
  and that it accepts the inputs;
- whether the whole draft publishes: `configuration` judges the errors about the action, its environment, the
  release's type, the rules that name it and the GitHub sources a workflow takes its repository or branch from,
  and names no others;
- whether you can confirm with a passkey: `step_up` says only that a start needs it, not whether you have a
  passkey, have just confirmed, or whether this server takes passkeys;
- what only the provider or the network knows, such as a default branch or where a host name leads;
- what a run gets once it is started: its id, number and link, and who approves it;
- what changes before you start: a lock, a freeze or a newly published configuration.

So a dry run with nothing that blocks does not promise that the run succeeds. You may ask 30 times a minute of
what is published. A try of a draft checks it, and counts with your 15 checks a minute instead.

## A run after it is asked for

Accepted requests are queued or await approval. Approval requests expire. A queued run is sent about 5 seconds
after it is asked for, or at once in a protected environment; one that waited for approval is due as soon as
it has the last one. Before sending a run Grant judges it again, and one it refuses then ends
`dispatch_failed`; so does one that has been due for more than 60 minutes, with `dispatch_expired`, without
being sent. A run holds its configured lock until it ends.

A send that may have started something leaves the run `queued`, holding its lock: no answer came, or one that
is neither success nor one of the [plain refusals](/connectors/http/#when-it-fails), which a 408 or a 409,
say, is not. The run's history says what became of the send and what to check. Where the executor can look for
its run, as `github.workflow_dispatch` can, Grant does. An `http.request` run has nothing to look with: it
stays until a report ends it, its time limit passes, or a person who has checked the target cancels it, as
below.

A run that has not been sent to a provider can be cancelled on its page in the dashboard, or with
`POST /api/v1/runs/{runId}/cancel`, by the person who asked for it, a project admin or an organization owner
or admin. The same request cancels a run
that Grant may have sent but cannot tell whether it started, once you have checked your CI or provider: add
`"confirmMayStillBeRunning": true` to the body, 60 seconds or more after Grant began sending it. The run may
still be working. A report that a cancelled run's workflow sends is noted on the run, which stays cancelled. A
`finish` report on a running run of result mode `manual` is noted on it too, without ending it, because a
person finishes such a run; a report on one that Grant could not tell had started moves it to `running`. Once
such a run is `timed_out`, neither a person nor a report can finish it, though a report that arrives in the
next 15 minutes is still noted. Project configuration approval is already available; it is separate from
approving a run.

A person does their part of a running run on its page in the dashboard, or over HTTP.
`POST /api/v1/runs/{runId}/checklist` with `{"itemId": "…", "checked": true}` ticks an item of a
`manual.checklist` run, or unticks it with `false`, and records who did it and when.
`POST /api/v1/runs/{runId}/finish` with `{"status": "succeeded"}` or `"failed"`, and an optional `"note"` of 1
to 2000 characters, ends a run whose result mode is `manual`. Both need a signed-in session and an `Origin`
matching the Grant instance. The checklist's `completedBy` says who may use them: `runners`, the default and
the rule for a manual run without a checklist, is anyone who may run the action now; `requester` is the person
who asked for the run, while they may still run the action; a list of project roles admits whoever holds one.
Unless `requireAllRequired` is `false`, success needs every required item ticked: the refusal names the
missing ones, and failing needs none. A project admin, or an organization owner or admin, can always finish
such a run as failed, whatever `completedBy` says and whether or not its action is still published, so that a
run and its lock never wait on one person. Both are still taken after the run's time limit, until something
ends the run, and in an archived project too. Repeating a
finish with the same status answers with the run and records nothing more, not even a new note. A note longer
than 2,000 characters once the credentials in it are hidden is cut there. A finish with both a session cookie
and a run token is refused with `400 auth.ambiguous`. A running checklist cannot be cancelled: it is finished
as failed instead.

Reading a run with `GET /api/v1/runs/{runId}` says in `mine`, under `approval` and under `checklist`, what you
may send now. Where something would be refused, `blocked` has the `code` and `title` of the refusal. On an
approval it is why approving is refused, or else why rejecting is, and `rejectBlocked` is why rejecting is. On
a checklist it is why the run cannot be marked succeeded, which is also why anything else there is refused,
except that `canTick` is `false` with no reason where there are no items to tick. Where required items are not
ticked it says so, though you can still tick them or finish the run as failed; `items` shows which they are.

The settings of a `manual.checklist` action are checked when a configuration is validated, published or
approved: one that no run could be started with is refused, naming the setting. Importing and exporting only
warn, so that the new draft can put it right.

The names a condition reads (`visibleWhen`, and the `when` of a rule or route) are checked at the same times.
One that can never succeed, such as a misspelt release field or `"x" in release.tag`, which is a text, is
refused. One that may fail for some releases is a warning that says how to guard the name, as is `has()` of a
name nothing has. `environment != null` and the like vouch for the names under what may be absent; a
condition is not narrowed by a release's type or status. A rule that reads a fact Grant does not record yet
is a warning that says what the rule will then do to its actions, and a route's says what else gets nothing
when it fails. Importing and exporting only warn. `default.expr` is checked only for a variable that is not
there (`CFG-718`). Nor is a namespace checked that is reached other than by its name, as in `dyn(environment).name`. The name at a position in a list, such as `changes[0]`,
is checked only in a list a release event always has empty: refused where the condition cannot succeed with
it, and warned of where nothing else in the condition looks at the list.

A release does not always come with its authors or its changes, and Grant cannot tell a list it was told
nothing of from an empty one. So in a rule, and in a `visibleWhen`, `release.authors`, `release.changes` and
`release.changesTruncated` are null for such a release. What takes one then fails, as `size()`, `exists()`,
`!` and a position such as `changes[0]` do, and a rule whose condition fails applies. A comparison of one does
not fail: `==` and `!=` answer on null and `has()` is true of it, so that `release.changesTruncated == true`
is false there. Say what a condition holds of a release without them: `release.changes == null || …` for one
that is to hold, `release.changes != null && …` for one that is not, and the same with `authors`. Templates
and cards write an empty list, and a release event carries no change list at all.

A condition is given the newest 250 changes, and `release.changesTruncated` is true where there are more.
A rule that looks among them holds for a longer list too with `|| release.changesTruncated`. In a
`visibleWhen` true shows the button or the input, so the guard there is the other way round:
`(…) && !release.changesTruncated`. Beside a check for null either goes inside it, as in
`release.changes != null && (… || release.changesTruncated)` and
`release.changes == null || (… && !release.changesTruncated)`: without the parentheses,
`release.changes != null && … || release.changesTruncated` fails for every release that was sent no list. Of
the authors, the 100 with the most commits are kept, and nothing tells a condition that there were more.

Publishing warns of a rule or `visibleWhen` that compares one of the three with anything but null and never
asks for null, or asks `has()` of one; and of one that looks through `release.changes`, or compares their
number so that 250 answers otherwise than more would, and never asks `release.changesTruncated`. It does not
look into `dyn()`, a list written out or the sides of `?:` around these, so no warning is not proof.

`has()` is true of a name that holds null, such as `has(release.buildUrl)` of a release with no build link, or
`has(c.pr)` of a change with no pull request: compare with `!= null` instead.

A comparison between two types is warned of too, where the types are known: of names, of written values,
and of what `size()`, `int()`, `timestamp()` and a few others answer. `release.version.major == "1"` is never
true, as the major version is a number, so a rule written so never applies. A JSON field holds what the
project sends, so nothing is said of it, nor of a comparison with `null`.

A name that a condition takes for true or false, alone or under `&&`, `||`, `!` or `?:`, and that holds
something else is told of (`CFG-302`): compare it with a value. It is refused where the condition can then
never answer, such as `release.tag` written on its own, and a warning where another side of it can decide, as
in `environment.protected || release.tag`. Of a custom field of a release it is a warning, as an older release
may hold the field’s former type, and a JSON field is not judged. Importing and exporting only warn, and what
is published already runs as it did.

An action’s `visibleWhen` that fails, or gives something other than true or false, offers no button. A run asked
for all the same is refused, saying that the condition is broken and that a project builder has to correct it.
Where it is a value of the release that is over a size limit, so that no condition can be read for that release,
the refusal says that instead, and names the value. An input with a `visibleWhen` is then refused too where
the answer matters: a value was sent for it, it is required, or its type cannot be run. An optional input left
empty is taken as not shown. A route that cannot be read is logged with the value’s name.

A route that fails sends nowhere, and the default channel is then not used. The one exception is a route that
could not have matched anyway, the values that are null being what they are: nothing is under a null, and
neither `in` nor a comprehension can look in one. So `event.environment.id == "production"` of a release
event, which has no environment, only does not match. A null given to a function or to `<` and its like is a
failure like any other: guard it, as in `event.release.url != null && event.release.url.startsWith("https")`.
Publishing warns of the plain case of this: a value that may be null given straight to a function, arithmetic or
`<` and its like, in a condition that neither compares it, or what it is under, nor asks for it with `in` or
`has()`. In a rule or `visibleWhen` it warns too of a read through a position of `release.authors` or
`release.changes`, of `release.changesTruncated` given as the condition of `?:`, and of it left beside
`release.changes != null && …` in an `||`. It looks for no other case, so no warning is not proof that a
condition cannot fail.

## What isn't wired in yet

Deciding inside chat: a card's Approve and Reject open the run's page in the dashboard. Stopping a run at its
provider; break-glass; and a project role management page.

See the [README](https://github.com/grantgate/grant#readme) to run Grant from source.
