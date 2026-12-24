---
"@grantgate/core": patch
"@grantgate/server": patch
---

Replace recognisable credentials with `[REDACTED:<type>]` in the note and links a workflow reports, before they are stored: Grant, webhook, GitHub and Slack tokens, PEM and PGP private keys, including ones cut off at either end, and signed or encrypted JSON Web Tokens whose parts are not unusually short. Text before the END line of a key with no BEGIN line is hidden too. Other secrets, such as passwords and cloud keys, are not caught, and percent-encoded or line-wrapped credentials are not decoded, so workflows must still not send secrets. The callback routes are still not mounted by the server entry point.
