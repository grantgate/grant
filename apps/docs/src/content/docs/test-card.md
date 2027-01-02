---

title: Send a test card
description: See that a channel gets cards before a release does.
---

On **Channels & Routing**, whoever may configure a project has **Send a test card** on each channel's row. It
posts one card to that channel, once, as the saved draft has it, or as published where there is no draft. A
change still being saved is saved first.

The card names the project, the channel, who sent it and when, says that nothing was released or run, and links
to Grant. It has no buttons.

## What it answers

- **Sent:** the chat took the card. Look for it there.
- **Failed:** the card is not there, with why and what to do about it.
- **Not known:** Grant cannot tell whether the card arrived. Look in the chat before you send another.

## When there is no button

- The channel's connection is missing, turned off, not allowed for the project, or of another chat: the row says
  which.
- A webhook channel’s target is not the name of a secret, or a Chat app channel’s is not a space name. Change
  the channel. Where the target holds a URL, replace that webhook in the chat as well.
- A webhook channel has no address under the name it gives. A project admin, or an owner or admin of the
  organization, sets it on the project's **Secrets** page.
- The project has a protected environment and the channel does not post where the published configuration has it
  post. Publish it first. The card then says of the channel what is published.
- The project is archived.

## Limits and records

A person can send 5 test cards a minute, and a channel is sent one test at a time. A chat that asks Grant to
slow down is left alone by tests as by the cards of releases and runs.

Each test that is sent is on the **Audit** page, with where it went unless it failed. Of a webhook channel that
is the name of the secret that holds the address, never the address.

A script with a signed-in session can send one with
`POST /api/v1/projects/{project}/channels/{channel}/test`. API tokens are not accepted.
