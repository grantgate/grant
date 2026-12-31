---

title: Importing a project
summary: Creates a new project from a template or an exported file, as a draft.
related: [project.export, revision.publish]
---

Paste the file or open it, then **Check**. Grant shows what it would run, who may run it, and which values it needs. Nothing in the file is run. Grant reads JSON only.

Give the project a name and a slug, fill in the values, and choose your connections. A connection can be left for later: publishing reports it until it is chosen.

Tick that you have read what it would run. The project is created with the file as its draft. Check it, then [publish](revision.publish) it like any other change.

A file holds the names of secrets, never their values. Add each value to the connection that uses it, or set it on the project's Variables and secrets page.

It takes an owner or admin of the organization.

**Example:** start from the Container web app template, choose your GitHub connection, and give the repository as `acme/app`.
