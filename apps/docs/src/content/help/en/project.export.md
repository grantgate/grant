---

title: Exporting a project
summary: The published configuration as a file that this or another Grant can import.
related: [project.import, connections]
---

The file holds what is published, not the draft. Releases, runs, roles and members are not in it. Every connection becomes a choice to make at import. Secrets go by name, never by value.

**A project** keeps your values unless you leave them out: where channels post, people's emails, variable values and repositories.

**A template** is for other teams to start from. It always leaves out every email, and where channels post, though the secret name of a webhook stays. It needs an id, name, version and description.

Variable values are written in the file in both cases. Read them before you share it, and leave out what is not for others.

Exporting needs the right to configure the project.

**Example:** export as a template, leave out the value of `STORE_URL`, and give the file to another team.
