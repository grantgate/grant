---
'@grantgate/card-model': minor
'@grantgate/core': patch
'@grantgate/server': patch
'@grantgate/web': patch
---

The card of a run that waits for approval has **Approve** and **Reject** buttons that open the run's page,
where a person signs in and decides; nothing is decided in chat. It no longer names the REST routes, and a
saved copy of the old card leaves that line off. A run card's **Open in Grant** and `run.url` open the run's
page.
