---

title: HTTP connection
description: Send one HTTP request from a release button.
---

An HTTP connection is for anything that starts a deploy with a request: a webhook, a CI server's API, a
script behind a proxy.

Each run of an action that uses it sends one request, as described below.

## Create a connection

- **Base URL**: `https`, on port 443 or 8443, without a user, query or `#fragment`, and without spaces,
  backslashes or `.` and `..` segments. A private address must be listed in `GRANT_EGRESS_ALLOW_PRIVATE` by
  whoever runs Grant.
- **Secrets**: the values actions send in headers or auth, under upper-case names such as `API_TOKEN`.
  Changing the base URL needs every secret typed again, because they are sent there, and removes the values
  projects keep for the connection.
- **Test** asks the base URL for its headers, without credentials.

## Secrets a project keeps

A project can keep its own value of a secret name for an HTTP connection. Its runs use that value in place
of the connection's own secret of the name. No other project is affected.

- **Set it** on the project's Variables and secrets page, under Secrets, or with
  `PUT /api/v1/projects/{project}/secrets/{connectionId}/{name}`. Listing, setting and deleting take a
  signed-in session: no API or run token reaches them. No route returns a value.
- **Who:** project admins and builders, and owners and admins of the organization. A name that an action can
  reach a protected environment with, in the published configuration, the open draft or a run not sent yet,
  takes a project admin, or an owner or admin of the organization, and a
  [passkey confirmation](/passkeys/). Where the configuration cannot tell, the name counts as protected.
- **Sent only to that connection's address.** Changing the base URL removes the values projects keep for it,
  after saying how many: over the API, send `confirmRemovedProjectSecrets` with the number of values. A project
  that lost one then uses the connection's own secret of the name, where there is one. Deleting the connection
  deletes them.
- **Deleting** a value is refused while the published configuration reads the name and the connection keeps
  none of that name. Where the project may no longer use the connection, the value can always be deleted by
  those who may set it.
- **Who set each value** is listed with it. The name is what the account calls itself. Who may manage access to
  the project is shown its email address too, where the account has proved it.
- **A name neither keeps** is a warning when publishing. A run that needs it stops before anything is sent.
- **A value written before it was protected** may be anyone’s who could set it then, and it is what production
  would be sent. Validating, publishing and approving warn of it (`CFG-719`) where an action that can reach a
  protected environment would newly read the project’s value: they say who set it, when, and its fingerprint.
  Anyone can change their own name, so read it as what the account calls itself. Who may manage access to the
  project (project admins, and owners and admins of the organization) is told its email address too, where the
  account has proved it.
  Publishing and approving ask for these to be confirmed by themselves, apart from other warnings, and again
  where a value has changed since. The warning is not repeated once the configuration is published.
- **The audit log** records `secret.written` and `secret.deleted` with the name, connection, version and
  fingerprint.

Protection is about who may change a value, not about which action may send it: an action with no protected
environment can still send the name through the same connection. A separate connection does not prevent that,
since any action can name any connection of the organization. Look at a new action that reads such a name
before you run it.

## Action settings

Grant checks these settings when a draft is validated or published: a request that could never be sent is
not published, and each problem names the setting and says how to fix it. An import does not refuse them:
checking the file lists them as warnings, and the answer to the import lists them as publishing will, for
the new draft to put right.

`path`, `headers`, the credentials (`auth.secret`, `auth.username`) and the pointers of `runRef` and `links`
may be templates. `method`, `contentType`, `auth.type`, `auth.name` and `success.statusCodes` are written as
they are. A `path` begins with a `/` of its own, not one from a template.

The names a template reads are checked too, here and in the mapping. A misspelt input, release field or
variable that no run could have is refused, and read through `default` it is a warning, since the template
would always render that. A name that only some releases or runs have is a warning too. A value that is never
known when a run is sent, such as `run.startedAt`, is refused unless read through `default`. When a name is
close to one there is, the message suggests it.

`auth` takes `type`, `secret`, `username` and `name` only, and whatever the type, a `secret` written there
refers to a secret. Publishing warns of an `Authorization` or `Cookie` header that refers to no secret, since
what is typed there is stored with the project.

```json
{
    "method": "POST",
    "path": "/apps/{{ project.slug }}/deploys",
    "auth": { "type": "bearer", "secret": "{{ secrets.API_TOKEN }}" },
    "runRef": { "pointer": "/id", "urlPointer": "/url" },
    "links": [{ "label": "Logs", "pointer": "/logs_url" }]
}
```

| Setting               | Default   | Meaning                                                                              |
| --------------------- | --------- | ------------------------------------------------------------------------------------ |
| `method`              | `POST`    | `GET`, `POST`, `PUT`, `PATCH` or `DELETE`. `GET` sends no body.                      |
| `path`                | none      | Added to the base URL, which is called as it is without one. Percent-encode spaces.  |
| `headers`             | none      | A map of names to values. Values may use secrets.                                    |
| `auth`                | `none`    | `bearer` (`secret`), `basic` (`username`, `secret`) or `header` (`name`, `secret`).  |
| `contentType`         | `json`    | `json`, or `form` for a flat map of fields.                                          |
| `timeoutMs`           | `10000`   | Up to `30000`. The server also gives up if no response headers arrive in 10 seconds. |
| `success.statusCodes` | `200-299` | A range, or a list such as `[200, 202]`.                                             |
| `runRef`              | none      | JSON Pointers to the run's id (`pointer`) and address (`urlPointer`) in the answer.  |
| `links`               | none      | Up to 10 links from the answer, each a `label` and a JSON Pointer.                   |
| `includeGrantContext` | `true`    | Sends `X-Grant-Context`. The `callback` result mode needs it.                        |
| `retryOnConnectError` | `true`    | Tries again when the request certainly never left.                                   |

Secrets are used in `headers`, `auth.secret` and `auth.username` only, never in the path or the body.

A `path` cannot leave the base URL's own path. Before the `?`, Grant refuses `.` and `..` segments however
they are encoded, encoded control characters, and percent-encoded bytes that are not UTF-8.

## What Grant sends

The body is the action's mapping. Grant adds `Idempotency-Key` and `X-Grant-Run-Id` (both the run's id),
`User-Agent: Grant/<version>`, and `X-Grant-Context`: base64url JSON with the run's address, callback URL and
run token. It asks for an uncompressed answer with `Accept-Encoding: identity`. Your headers cannot set
these, `Host`, `Content-Type`, `Content-Length` or the other headers of the connection itself, nor
`Content-Encoding`, `Content-Range` and `Range`.

## An example

For release `v2.3.0` of the project `shop-web`, with the field `image`, the input `replicas` at 3 and Alice
pressing the button, the settings above with this mapping:

```json
{
    "image": "{{ release.fields.image }}",
    "replicas": "{{ inputs.replicas }}",
    "notes": "Requested by {{ actor.name }}"
}
```

send, on a connection whose base URL is `https://deploy.acme.example`:

```http
POST https://deploy.acme.example/apps/shop-web/deploys
Authorization: Bearer <API_TOKEN>
```

```json
{ "image": "ghcr.io/acme/shop:2.3.0", "replicas": 3, "notes": "Requested by Alice" }
```

## Results

Use `callback`, `manual` or `fire_and_forget`. Grant cannot read a status from an HTTP target.

A target that reports back reads `X-Grant-Context`, which needs `includeGrantContext`: base64url JSON with
`v`, `runId`, `runUrl`, `callbackUrl` and `token`. `runUrl` is the run's page in Grant, with its
organization in the query (`?org=`). It calls these with `Authorization: Bearer <token>`:

- `POST <callbackUrl>/finish` with `{"status": "succeeded"}`, `"failed"` or `"cancelled"`, to say how the run
  ended. Under `callback` this is what ends the run; under `manual` it is only noted.
- `POST <callbackUrl>/events` with a `note`, `links` (a list of `label` and `url`), or both, to report
  progress.

A `finish` may carry `note` and `links` too. Each server process takes 60 results and, apart from them, 60
events a minute for one run. Past that Grant answers `429` with `Retry-After`: the report was not recorded, so
send it again after that time.

A link in a report is left out, and the rest of the report taken, when it has a user name or a password in it,
or white space, an angle bracket, a double quote or a hidden character, such as a bidirectional mark. The same
holds for a report sent with `grant run finish`.

A link or run address from an answer is kept only when it is `https` (or on the origin of an `http` base URL)
and holds no backslash. Nothing is kept that holds a secret or the run token, the base URL's own host aside,
so a short value kept as a secret, such as a user name, can cost you a link. When a value is missing or
withheld, the run still counts as accepted, keeps Grant's run id if it has no other, and its note names the
value.

## When it fails

Grant does not send a request again if the target may have received it.

| What happened                                       | What it means                                                 |
| --------------------------------------------------- | ------------------------------------------------------------- |
| Could not resolve or connect                        | Never sent: tried again, unless `retryOnConnectError` is off. |
| A private or blocked address                        | Never sent: fix the base URL or the server's egress settings. |
| A plain refusal, listed below                       | The target refused it. Fix the settings, then run again.      |
| Any other `4xx`, such as 408, 409 or 425            | Grant cannot tell. Check the target first.                    |
| `5xx`, a time-out, a broken answer or one over 1 MB | Grant cannot tell. Check the target first.                    |
| A redirect, or a status not listed as success       | Grant cannot tell. Redirects are never followed.              |

The plain refusals, of an HTTP request as of a GitHub dispatch, are 400, 401, 402, 403, 404, 405, 406, 407,
410, 411, 412, 413, 414, 415, 421, 422, 426, 428, 429, 431 and 451.

Where Grant cannot tell, the run stays open and keeps its lock: it has no way to look for what the target did,
so the run waits for the target's report or for its time limit. To end it sooner, check the target, then cancel
the run 60 seconds or more after Grant began sending it, with `"confirmMayStillBeRunning": true`, which frees
its lock, whether or not the target did anything.

Chat says nothing more of such a run until it ends: a run's card tells of the approval it waits for, of its
start and of its end. The action's `result.timeout`, 2 hours where it sets none, is how long that can take.

## Not available yet

Status polling, Standard Webhooks signing, and requests to hosts other than the base URL's.
