---

title: Anything else goes to
summary: The channel that gets an event no route took.
related: [channels, routing]
---

It gets the news of releases and runs for which no route matched.

It gets nothing where some route matched, or where a route's condition could not be judged. A channel an action notifies is added either way.

With no default channel, news that no route takes goes only to the channels its action notifies.

**Example:** a project with one channel needs no route: make it the default.
