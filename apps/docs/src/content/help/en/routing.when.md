---

title: When a route takes an event
summary: The condition of a route, on the event that happened.
related: [routing, routing.try]
---

The events are: a release is ready or failed, and a run waits for approval, started or finished. The condition reads the event, the project and the time `now`.

```
event.type == 'run.finished'
event.status == 'failed'
event.release.type == 'production'
event.environment.id == 'production'
```

A release event has no environment, action or run, so a condition such as `event.environment.id == 'production'` does not take it.

A value Grant does not have for a run does not take the event either.

**Example:** only runs in Production that failed:

```
event.environment.id == 'production' && event.status == 'failed'
```
