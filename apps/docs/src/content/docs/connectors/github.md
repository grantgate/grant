---

title: GitHub connection
description: Start a GitHub Actions workflow from a release button.
---

A GitHub connection starts a `workflow_dispatch` workflow and records how its run ends. Grant signs in as a
GitHub App that you own.

## The GitHub App

- Give it the repository permission **Actions: Read and write**. GitHub adds **Metadata: Read-only** itself.
  **Contents: Read-only** is needed for two [lists](#lists-to-choose-from) alone: of branches, and of the
  inputs a workflow declares.
- Install it on every repository whose workflow Grant is to run. A permission added later has to be accepted
  on each installation.
- It needs no webhook. Grant receives none from GitHub: it asks GitHub for a run's status.

Each call uses a token limited to the one repository and the permission the call needs. The list of
repositories is the exception: it uses a token for the whole installation, with **Metadata: Read-only**.

## Create a connection

- **Client ID** and **Private key**: from the App's settings page. Paste the whole `.pem` file.
- **App ID**: optional.
- **API URL** and **Web URL**: only for GitHub Enterprise Server, both `https`. A private address must be
  listed in `GRANT_EGRESS_ALLOW_PRIVATE` by whoever runs Grant.
- **Webhook secret**: leave it empty.

**Test** signs in as the App with the key, lists where it is installed, and reads what the App asks for and
what each account has approved. It starts nothing. It fails when the App does not ask for **Actions: Read and
write**, or when no installation has approved it, and warns when only some have not, when the App is installed
nowhere or when an installation is suspended. It does **not** check that a particular repository is in an
installation, or that the workflow exists and declares its inputs. Those show only when a run is sent.

An installation on an enterprise account is given no repositories, so it is left out of this; where the App is
installed only there, **Test** warns that it could not check.

A permission the App asks for later is not given until an owner of each account approves the request GitHub
sends them. Until then the installation keeps what it had.

## Lists to choose from

The API lists what a connection reaches, for a form to offer instead of free text:
`GET /api/v1/connections/{id}/lookup/{list}`. The dashboard does not use it yet.

| List              | What it holds                                   | Permission of the App   | Who may read it                           |
| ----------------- | ----------------------------------------------- | ----------------------- | ----------------------------------------- |
| `repos`           | repositories of every installation              | **Metadata: Read-only** | the organization's owners and admins      |
| `workflows`       | the workflows of `?repo=owner/name` that are on | **Actions: Read-only**  | also who configures the `?project=` named |
| `branches`        | its branches                                    | **Contents: Read-only** | the same                                  |
| `tags`            | its tags                                        | **Metadata: Read-only** | the same                                  |
| `workflow_inputs` | the inputs `&workflow=deploy.yml` declares      | **Contents: Read-only** | the same                                  |

`repos` shows the names of **every repository of every installation of the App, private ones too**. A GitHub
App that is **public** can be installed by anyone, and the repositories of those strangers' accounts are in the
list as well. Someone who configures one project only is not shown it: they type `owner/name`, and can then
list that repository's workflows, branches and tags, and the inputs its workflows declare. That holds for every
repository the connection reaches, whether or not their project uses it.

A list may say it is `incomplete`. `?q=` searches only what Grant has read, so a value it does not find may
still be there: type it. A workflow is listed whether or not it declares `workflow_dispatch`. Grant keeps a
list for a minute, and reads at most ten lists a minute from GitHub for a connection.

`workflow_inputs` reads the workflow file in `.github/workflows` on `&ref=`, a branch or tag, or else on the
default branch. Each item is an input, with its `type` (`text`, `number`, `boolean` or `choice`), whether it is
`required`, and its `default` and the `options` of a choice where it has them. Where there is nothing to read it
from, the list is empty and `unusable` says why: the file has no `workflow_dispatch` trigger, is not UTF-8 or
YAML, or is over 64 KB.

A `default` or option is given as the file writes it, an empty one too. It is left out, and the list is
`incomplete`, where Grant cannot give it so: it is over 255 characters or holds `{{` or a hidden character, or it
is a number or a boolean left unquoted that could be read two ways, such as `1.10`, `007`, `0.00001` or `True`.
GitHub does not say which it takes, so quote such a value in the workflow. An input with such a name is left out
as well. The list is `incomplete` too where the file says what Grant does not understand, such as another type
or a `required` that is not `true` or `false`.

## Action settings

```json
{ "repo": "acme/app", "workflow": "deploy.yml", "ref": "main" }
```

| Setting               | Default                 | Meaning                                    |
| --------------------- | ----------------------- | ------------------------------------------ |
| `repo`                | the first GitHub source | `owner/name`.                              |
| `workflow`            | required                | The workflow's file name.                  |
| `ref`                 | see below               | The branch the workflow runs on.           |
| `includeGrantContext` | `true`                  | Sends the `grant_context` input, as below. |

Without `repo`, the action uses the repository of the project's first GitHub source. Without `ref`, it uses
the default branch written on the project's source for that repository, or else the repository's own.

`repo`, `workflow` and `ref` may be templates, and none may use a secret. The mapping gives the workflow's
inputs: at most 25 counting `grant_context`, 60 KB in all, and never holding a secret. A name is letters,
digits, `-` and `_`, starting with a letter or `_`. No two names may make the same environment variable, as
`app-name`, `app_name` and `APP_NAME` do.

## An example

For release `v1.4.2` and Alice pressing the button, the settings above with this mapping:

```json
{
    "release_tag": "{{ release.tag }}",
    "requested_by": "{{ actor.email }}",
    "build_number": "{{ release.version.patch }}"
}
```

start the workflow with these, and Grant adds `grant_context` to the inputs:

```json
{
    "ref": "main",
    "inputs": { "release_tag": "v1.4.2", "requested_by": "alice@acme.test", "build_number": "2" }
}
```

## The workflow

- Its file must be on the repository's default branch, which GitHub requires, and on `ref`.
- `on.workflow_dispatch.inputs` must declare every input the mapping sends, and `grant_context`. GitHub
  refuses a dispatch with an input the workflow does not declare, and the run ends `dispatch_failed`.
- `run-name` must hold `grant:<run id>`. It is how Grant finds a run whose answer was lost.

`grant_context` is JSON with the run's id and address, its callback URL and its run token. Turn
`includeGrantContext` off only for a workflow that cannot declare it: the `callback` result mode then cannot
be used, Grant cannot search for a lost run, and an older GitHub Enterprise Server, which does not say which
run a dispatch started, is refused unless the result mode is `fire_and_forget`. With it off, chat also says
nothing of a dispatch whose answer was lost, such as after a 5xx from GitHub, until the run passes its time
limit (`result.timeout`).

The workflow Grant writes for an action gives each input to its steps as `GRANT_INPUT_<NAME>`: the name in
capitals, with `-` as `_`. The prefix keeps an input such as `path` or `home` from replacing the variable the
shell and the runner read.

It checks out the branch it is started on, not the release. Where an input is `{{ release.tag }}` and nothing
else, the file holds a `ref` for it under the checkout step, commented out: turn it on for a job that builds
the release itself. The tag then has to exist in the repository.

```yaml
on:
    workflow_dispatch:
        inputs:
            release_tag: { type: string, required: true }
            requested_by: { type: string, required: true }
            build_number: { type: string, required: true }
            grant_context: { type: string, required: true }

run-name: "${{ github.workflow }} · grant:${{ fromJSON(inputs.grant_context).runId }}"

jobs:
    deploy:
        runs-on: ubuntu-latest
        steps:
            - uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683 # v4.2.2
            - name: Deploy
              env:
                  GRANT_INPUT_RELEASE_TAG: ${{ inputs.release_tag }}
                  GRANT_INPUT_REQUESTED_BY: ${{ inputs.requested_by }}
                  GRANT_INPUT_BUILD_NUMBER: ${{ inputs.build_number }}
              run: ./scripts/deploy.sh
```

## Result modes

| Mode              | What ends the run                                                                                 |
| ----------------- | ------------------------------------------------------------------------------------------------- |
| `provider_status` | How GitHub says the workflow run ended. The default. A report is only noted.                      |
| `callback`        | The workflow's report. A failure or cancellation on GitHub ends it too; a success alone does not. |
| `manual`          | A person, with `POST /api/v1/runs/{runId}/finish`. A report is only noted.                        |
| `fire_and_forget` | GitHub accepting the dispatch: the run is `succeeded` at once.                                    |

A report from the workflow never ends a `provider_status` or `manual` run. Under `provider_status` GitHub's
word stands, since the run token can be read by others than the workflow. A report that disagrees with it is
logged and put on the run as `CALLBACK_MISMATCH`.

Grant looks at GitHub 30 seconds after a run starts, and again 30 seconds after each change it sees. While
nothing changes it looks after 1 minute, then 2 minutes, then every 5 minutes. **An end can therefore show up
to about five and a half minutes late**, and later when GitHub asks Grant to slow down.

## Report from the workflow

For the `callback` result mode, add this as the last step. It calls Grant's API with the address and token in
`grant_context`, read from the event file so that neither is printed with the step's environment. It needs
`bash`, `jq` and `curl`, which GitHub's Ubuntu runners have.

```yaml
- name: Report the result to Grant
  if: always()
  shell: bash # the step needs jq and curl too
  env:
      JOB_STATUS: ${{ job.status }}
  run: |
      context=$(jq -er '.inputs.grant_context' "$GITHUB_EVENT_PATH")
      url=$(jq -er '.callbackUrl' <<<"$context")
      token=$(jq -er '.token' <<<"$context")
      echo "::add-mask::$token"
      case "$JOB_STATUS" in
          success) status=succeeded ;;
          failure) status=failed ;;
          *) status=cancelled ;;
      esac
      code=$(curl -sS --retry 5 --retry-connrefused --max-time 30 -o grant.json -w '%{http_code}' \
          -X POST "$url/finish" -H @- -H 'Content-Type: application/json' \
          -d "{\"status\":\"$status\"}" <<<"Authorization: Bearer $token")
      cat grant.json
      # 409: the run takes no result any more: it was cancelled, say, or an earlier try got through.
      [ "$code" = 200 ] || [ "$code" = 409 ]
```

The body may also hold a `note`. Grant must be reachable from the runner at the address it is configured with.

Each server process takes 60 results and, apart from them, 60 events a minute for one run, and answers `429`
with `Retry-After` past that. `--retry` waits as long as it says and sends the report again.

`grant_context` is a workflow input, so **anyone who can read the repository's Actions may be able to see the
run token**. It works for that one run only, but whoever holds it can say how a `callback` run ended. Use
that result mode only in repositories where every reader may be trusted with that.

## Which workflow run is which

To follow a run, Grant has to know which run of the workflow is the one it started.

- GitHub.com answers a dispatch with the workflow run's id, and Grant follows that run.
- When the answer names no run, as on an older GitHub Enterprise Server, or never arrives, Grant searches the
  runs of that workflow that a `workflow_dispatch` created from one minute before the send to ten minutes
  after it, for `grant:<run id>` in the run's title. Your `run-name` puts it there.

Finding nothing shows that nothing started only if the search could have found the run. When one of those runs
has no `grant:` marker at all, as runs of a workflow without this `run-name` do, or when there are more than
500 to read, Grant cannot tell: it goes on searching and keeps the lock, as after a search that fails.

## Time limit

A run has 2 hours from when it is sent, or the action's `result.timeout`, from `1m` to `7d`. At the limit
Grant asks GitHub once more, then ends the run `timed_out` and frees its lock. The workflow is not stopped.

Under `callback`, a `succeeded` or `failed` report that arrives up to an hour after the limit replaces
`timed_out`. Under `provider_status` and `manual` the run stays `timed_out`, even if the workflow then
succeeds; a report that arrives within 15 minutes after it ended is noted.

## A send whose answer was lost

GitHub may have started the workflow without Grant hearing so, as after a `5xx` answer or a time-out. The same
goes for an answer that does not only say no: of the `4xx`, Grant takes only the
[plain refusals](/connectors/http/#when-it-fails) for a refusal, so not a 408 or a 409. Grant does not send
such a run again. The run stays `queued` and keeps its lock while Grant looks for the `grant:<run id>` marker:

- Found: the run is `running`. A `fire_and_forget` run is `succeeded`, and a report that comes later is
  refused with 409.
- Not found by a search two minutes or more after sending: `dispatch_failed`, and the lock is free. **Check
  GitHub before running it again.** A report that still arrives ends a `callback` or `fire_and_forget` run; on
  the others it is only noted, and only within 15 minutes.
- The search fails, or GitHub accepted the dispatch without naming the run: Grant keeps searching until the
  time limit. A report ends the run under `callback` or `fire_and_forget`, and moves it to `running` under
  `manual`. Under `provider_status` a report is only noted: the run stays `queued`, holding its lock, until a
  search finds it, its time limit passes or a cancel is confirmed.
- The action sends no `grant_context`: no search can find the run, which stays `queued`, holding its lock,
  until its time limit or a confirmed cancel.

## Cancel

- A run not yet sent: on the run's page in the dashboard, or `POST /api/v1/runs/{runId}/cancel`.
- A run Grant cannot tell was started: the same, after checking GitHub, with `"confirmMayStillBeRunning": true`,
  60 seconds or more after sending began.
- A running run: stop it in GitHub Actions. **Grant does not cancel on GitHub.** Under `provider_status` and
  `callback` it sees the cancellation and marks the run `cancelled`; under `manual` a person finishes it.
