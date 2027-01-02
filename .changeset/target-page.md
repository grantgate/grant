---
'@grantgate/web': patch
'@grantgate/config-model': patch
'@grantgate/server': patch
'@grantgate/words': patch
---

The Channels page, its form, the setup checklist, revision history and the read-only views of the
configuration no longer show a target that is not what its channel takes, which may be a URL, a token or a key,
and say what to do. Where a save is refused for a target, the draft bar, the channel's row and the
configuration's JSON editor say which one and why, and keep what was typed.

What is said in place of a URL fits the channel: only one of Google Chat is told of a space. A target of `null`
is no target yet, and saves.
