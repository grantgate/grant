---

title: Runs in chat
description: Which cards Grant posts and updates as a run moves, and what it leaves out.
---

Grant posts a run to the channels its event is routed to: those the project's routes give, or the default
channel when no route matches, and those the action's `notify` setting adds. The events are
`run.awaiting_approval`, `run.started` and `run.finished`, and each has a card template of its own.

## What the channel gets

- A run that waits for approval has a card of its own. It is updated as approvals come in, and says how the
  approval ended.
- Once a run is sent, its start and end are shown on the card of its release. That card shows the newest
  news, of the release or of one of its runs. A channel whose card shows that a run started has that card
  updated with how the run ended, whether or not the end is routed there.
- The card of a finished run has the release's buttons for the next steps, as its ready card does. A webhook
  channel's card has none.
- The title and note of a finished run are the action's, or those that a deploy result of the
  [older release route](/older-release-route/) gave.
- A run that did not succeed says why and what to do next, where Grant knows it: under its status, and in
  `result.error` for a card template of your own, which is empty on a success. These are sentences of Grant's
  or of its connector's: they may name a repository, a branch or the HTTP status that the provider answered
  with, and do not quote a provider's own words. A time such a sentence names is written in the channel's
  time zone, else the project's, else UTC, and says which.
- Once a release has been built again, its card is about that build. How a run of an earlier build ends is told
  on a card of the run's own, which says which build it was and has no buttons. The same card is used where the
  release's own card template posts a thread or a new message.
- Where a card cannot be updated, such as through a webhook or when its template posts a thread or a new
  message, the request for approval, the start and each result are posted once. Later approvals are not
  announced there.
- A run that is rejected, expires or is cancelled before it was sent changes only its approval card. An
  expired one says there why.
- A run that could not be sent says why on its approval card, and changes no other. One that needed no
  approval has no such card: the card of its release tells it.

## Approving

Grant has no page or button for approving yet. The card of a waiting run names the REST route,
`POST /api/v1/runs/{id}/approve` or `…/reject`. These routes take a signed-in session, not an API token.

## What is not posted

- Anything that happened before run cards were turned on, which is when Grant first starts with a version
  that has them. A run that already waits for approval then gets no card until something new happens to it.
- News more than a day old, such as after Grant was stopped for long.

A change reaches the channel within a few seconds, the newest news first. When a chat asks Grant to slow down,
Grant sends that channel nothing meanwhile and waits as long as it was asked to, or longer each time where the
chat names no time. Other channels are not held up. A card that would have to wait past an hour from the first
refusal is not sent. A message that may have reached the chat, though the chat did not say so, is not posted
again: a card can be missing, but not doubled. A card that is only kept up to date, such as that of a run that
has ended, is left alone once its message is found deleted.

## Two cases to know of

- A CI job on the older announce route that announces the same release again posts a new ready card, as
  before, also after the card showed news of a run. A run still going then updates the new card.
- While servers are upgraded one at a time, a server of the earlier version that stops while it posts a release
  card can leave the run card job unaware that the card changed. The next change of the run corrects it.
