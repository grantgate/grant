---

title: API tokens
summary: A CI token lets a pipeline announce releases of one project. It cannot start a run.
related: [access.members, releaseType.detection.sources]
---

Only owners and admins of the organization create and revoke tokens.

A token belongs to one project. It does one thing: announce a release. Starting a run takes a signed-in person.

The token is shown once, when you create it. Grant keeps only a hash of it. Put it in your CI's secrets.

It lasts 30, 90, 180 or 365 days here, 90 unless you choose. Revoking one stops pipelines that use it at once.

**Example:**

```
Authorization: Bearer grant_ci_…
```

A pipeline sends that header with the release to `/api/v1/projects/web/releases`.
