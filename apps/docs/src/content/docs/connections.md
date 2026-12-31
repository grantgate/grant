---

title: Connections
description: What Grant signs in to other services with, and which projects may use each one.
---

A connection holds the address and the secrets of one service. It belongs to the organization. An action names a
connection to run through, and a channel names one to post through.

Only an owner or admin of the organization adds, changes, tests or deletes one. Every member sees each
connection's name, settings and the names of its secrets, never a value. How to create one is on the page of
each kind: [GitHub](/connectors/github/), [Google Chat](/connectors/google-chat/) and
[HTTP](/connectors/http/).

## Who may use one

A new connection is open to every project. On its page, under **Who may use it**, an owner or admin can limit
it in two ways, which work together:

- **Only chosen projects.** A project created later is not in the list until someone adds it.
- **Send only to protected environments.** Actions are sent through it only for a protected environment.
  The health check of an environment, and the options an action's input reads through the connection, are
  held to the same. Release sources and channels belong to no environment and are not affected.

One connection that serves both staging and production cannot send only to protected environments without
stopping staging. Make two connections first, one for each.

Members who do not manage connections see whether one is limited, not the list of projects. In the builder, a
connection the project may not use cannot be chosen, and one that sends only to protected environments says
which environments of the action it leaves out.

## Changing a limit

- Allowing **more** than before (every project, one project more, or protected environments only turned off)
  needs a passkey confirmation from the last 5 minutes.
- Allowing **less** needs none. Where it would stop something a project has published, the page first lists the
  projects, and in each the actions, channels and other places that would no longer go through the connection.
  Nothing is saved until you choose **Save anyway**. It also says how many projects keep secrets for the
  connection that would be sent nowhere. Drafts and archived projects are not listed.

The audit log records each change, from what to what.

## What a limit stops

For a project that may not use a connection:

- its runs are not sent, and a dry run says so;
- no card goes to its channels of that connection, and a button on an older card only says that the card is no
  longer connected here;
- the lists read through the connection, such as repositories, are not offered;
- no secret value of its own can be set for the connection. A value kept from before is sent nowhere, and can
  still be deleted;
- a new project cannot be imported with it.

For a connection that sends only to protected environments, a run for any other environment is not sent.

A run that was already sent is still followed to its end.

## Publishing

Validating, publishing and approving a configuration check the same limits:

- a connection the project may not use (`CFG-215`), or a connection that sends only to protected
  environments named where there is none (`CFG-216`: by an action or its input options with no protected
  environment, or by the health check of an environment that is not protected), is an **error** where the
  configuration newly names it;
- where the published configuration already does the same, it is a **warning**, so that another fix can still
  go out. Nothing is sent through the connection there either way;
- an action, or its input options, with some protected environments and some not is warned of.

## Over the API

`POST /api/v1/connections` and `PATCH /api/v1/connections/{id}` take `projectIds` (`null` for every project)
and `protectedOnly`. A change that would stop something published is refused with `409 connection.limits_stop_uses`, the list and a
code; send the change again with that code as `confirmStoppedUses`. API and run tokens cannot reach these
routes.

A server of a version before these limits ignores them, so do not run one beside or roll back to one after
setting a limit.
