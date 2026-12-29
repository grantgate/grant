---

title: Notify
summary: Extra channels that are told of a run of this action.
related: [action.result, routing]
---

The project's [routes](routing) already decide which channels get the news of a run. A tick here **adds** a channel, and takes none away.

A channel can be told when a run needs approval, when it starts and when it ends.

A channel told of the start sees the end only where Grant can edit the card it posted. On a webhook channel, or where the card replies in a thread or is posted anew, tick the end too.

A run that is rejected or expires while it waits for approval, or is cancelled before it is sent, is not told as an end: the card that asked is updated instead, where it can be edited.

**Example:** add the on-call channel to the start and the end of a rollback.
