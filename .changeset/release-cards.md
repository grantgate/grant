---
'@grantgate/core': minor
'@grantgate/db': minor
'@grantgate/server': minor
---

Post release cards to chat. When a release is announced ready or failed, its card goes to the channels the project's routes choose (or its default channel), rendered from the project's card templates, most specific first, or the default ones. A later event of the same release updates the card in place where the channel can edit messages (a Google Chat app), and replies in its thread where it cannot (an incoming webhook); the same event again is not posted twice. Each card is kept in a new `card_message` table, and one card job at a time holds a card, reading the release only once it does, so a card is never posted twice and always shows the newest state. Every routed channel is tried; one that cannot get cards (no connection, a connection turned off or gone, a connector without a notifier) fails the job for good after the others are posted, and one that may get them later is retried. A route whose condition cannot be evaluated is left out and logged. Cards have no buttons yet, and the cards of superseded or withdrawn releases stay as they were. Core gains `routeEvent`, `selectCardTemplate` and `releaseCardInput`.
