---
'@grantgate/connector-google-chat': minor
'@grantgate/connector-sdk': minor
'@grantgate/card-model': minor
---

Add the Google Chat connector for a Workspace add-on or a plain Chat app. It checks Chat's token before reading a request, turns button presses, mentions and the app joining a space into events, takes the actor's email only from what Google verified, and posts, updates and direct-messages cards as a service account or through an incoming webhook, answering presses in the envelope each registration needs. Errors say what to fix, such as adding the app to a space. The connector SDK gains the notifier and interaction types, JWT decoding and RS256 verification, and a fake Google Chat for tests; card-model exports `BUTTON_OPS` and `chatPlainText`.
