---
'@grantgate/card-model': patch
'@grantgate/connector-google-chat': patch
'@grantgate/connector-sdk': patch
---

Answers in Google Chat read right whichever markup syntax the app is set to. New Chat apps read standard Markdown,
where the link Grant wrote, `<url|label>`, showed as broken text; an answer now gives its link as a button under
the words, or says that `GRANT_BASE_URL` is not an https address where there is none to give. Words that people or
a project wrote can make no formatting, link or mention in either syntax: where a `*`, `~`, backtick or `_` has a
partner to pair with, both are shown as characters that look like them. The connector SDK's fake Google Chat gains
`linkIn`, which reads an answer's button.
