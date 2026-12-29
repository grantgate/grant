---

title: How it posts
summary: As the Chat app, or through an incoming webhook of one space.
related: [channel.target, channels]
---

**As the Chat app** (the usual one). Grant posts as your app. Its cards have buttons that can be pressed in the chat. A press runs nothing by itself: whoever pressed gets a link, which only they see, to confirm in Grant. A card can be changed after it is posted. The app has to be added to the space.

**Through an incoming webhook.** Only the webhook's URL is needed. Its cards have no buttons that act, so people open Grant. A card cannot be changed once posted: later news comes as a reply in its thread, and a card that asked for approval goes on saying that it waits.

**Example:** the app for the channel releases are deployed from, a webhook for a space that only wants to hear about them.
