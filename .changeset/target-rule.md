---
'@grantgate/config-model': minor
'@grantgate/connector-sdk': minor
'@grantgate/connector-google-chat': patch
'@grantgate/core': patch
'@grantgate/words': patch
'@grantgate/cli': patch
'@grantgate/web': patch
---

One rule says what may be written as a channel's target: for a webhook channel the name of a secret, for a
Google Chat app channel a space such as `spaces/AAAA`, and for a channel of any kind never a URL or a part of
one. `targetFault` and `targetIssues` are the rule; `connector-sdk` hands on `holdsUrl`, which takes the place
of `holdsAddress`.

A URL written as a target stops a publish and an import (`CFG-611`). A target of the wrong shape is a warning
at publish (`CFG-721`), since only that channel gets no cards, and an error in an import. An export never
carries either: the target becomes a placeholder. The Google Chat connector posts to, and asks about, nothing
else, and repeats nothing of what it refuses.
