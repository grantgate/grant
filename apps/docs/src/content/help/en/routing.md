---

title: Who hears it
summary: Routes decide which channels get the news of a release or a run, by what happened.
related: [routing.when, routing.stop, routing.try, channel.default]
---

A route has a [condition](routing.when) on the event and the channels to send it to. Routes are read from the top, and **every** route that fits sends the event to its channels, until one that [ends the reading](routing.stop). A channel named twice gets one card.

The [default channel](channel.default) gets what no route takes, and an [action](action.notify) can add channels for its own runs.

A route whose condition cannot be judged sends nothing, and then the default gets nothing either.

A run’s card that is updated by editing the posted message goes on being edited, whatever the routes say by then.

**Example:** every finished run to "Releases", and every failed run to "On call" as well.
