---
'@grantgate/connector-sdk': minor
'@grantgate/connector-github': minor
'@grantgate/connector-google-chat': minor
'@grantgate/server': minor
'@grantgate/web': minor
---

Set up connections from the dashboard. A connector's manifest now says what its connections hold (`connection`: settings with their label, help and type, the secrets they keep, and whether other secrets may be added), and the GitHub and Google Chat connectors declare theirs: an existing GitHub App's client ID, App ID, addresses for GitHub Enterprise Server, private key and webhook secret; a Google Chat app's signer, registration, audiences and service account key, plus incoming webhook URLs by name. `GET /api/v1/connections/kinds` hands this to the dashboard, and creating or changing a connection refuses a setting or secret that does not fit, saying which and why; settings left empty are left out, an address is kept as `https://host/path`, and a setting the connector does not declare but the connection already holds is kept when sent back unchanged. The new Connections pages list an organization's connections for every member, and let owners and admins add one from its connector's form, change its settings, replace or remove its secrets (a secret is never shown again, only its fingerprint), and delete it, seeing where a connection still in use is used.
