---
'@grantgate/card-model': patch
'@grantgate/core': patch
'@grantgate/server': patch
'@grantgate/web': patch
---

Write Thai cards in the words of the dashboard: การ์ด, Release, Environment, Commit, Publish, Freeze, the
dashboard's words for a blocked run and one that could not be sent, and a space between a duration's numbers
and units. A run’s card posted before takes the new words the next time Grant looks at it, edited in place
once, and a release’s card when its release or the configuration changes. A saved copy of the older approval
card is still known.
