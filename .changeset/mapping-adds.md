---
'@grantgate/config-model': patch
'@grantgate/connector-sdk': minor
'@grantgate/connector-github': patch
'@grantgate/server': patch
---

An executor's mapping says which keys Grant adds to it by itself, and which setting leaves each out (`adds`),
so that a form can show them and count them against the most keys it takes. GitHub's workflow dispatch
declares `grant_context`.

The publish check's message about too many GitHub inputs names `grant_context` only where it is counted.
