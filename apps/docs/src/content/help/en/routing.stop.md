---

title: Read no route after this one
summary: When this route takes an event, the routes below it are not looked at.
related: [routing, routing.when]
---

It is off by default: while it is off, every route that fits sends the event.

Turn it on for a route that is meant to be the only one for its events. The channels of the routes above it still get the event, and so do those an [action](action.notify) adds.

A route that stops and cannot be judged ends the reading too.

**Example:** send everything of the hotfix release type to "On call" and stop, so that the general routes below say nothing of hotfixes.
