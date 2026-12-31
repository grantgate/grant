---

title: Channels
summary: A channel is a place in a chat where Grant posts cards about releases and runs.
related: [channel.mode, channel.target, channel.default]
---

A channel has a connection, which signs Grant in to the chat, and says where to post. For now only a Google Chat connection can post. Channels of other kinds reach nobody.

A channel gets news in three ways:

- a route sends it an event;
- it is the [default](channel.default), and no route took the event;
- an [action](action.notify) adds it for its own runs.

With none of these nothing is posted there.

A connection limited to other projects cannot be chosen, and no card goes through it.

**Example:** a channel "Releases" for the whole team, as the default, and a channel "On call" that the rollback action notifies.
