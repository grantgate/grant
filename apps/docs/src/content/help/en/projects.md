---

title: Projects
summary: Each project has its own environments, release types, actions, rules and cards.
related: [project.slug, project.import, project.archive]
---

A project is what you release: an app, a service, a site. It has its own configuration, releases, runs, roles and CI tokens. Connections and members belong to the organization, and projects share them.

There are three ways to start one:

- **Empty project:** a name and a [slug](project.slug). You write the configuration yourself.
- **A template:** a configuration that comes with Grant, such as Container web app.
- **An [import](project.import):** a file exported from a project of this or another Grant.

A template or an import starts as a draft. An empty one has none until your first change. Nothing runs until a draft is [published](revision.publish).

A template or an import needs an owner or admin of the organization. Any member can create an empty project, and becomes its Project admin.

A project cannot be deleted. It can be [archived](project.archive).

**Example:** one project `web` for the website and one `mobile` for the app, each with the environments it really has.
