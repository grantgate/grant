---
'@grantgate/db': patch
'@grantgate/server': patch
---

A card job that stalled and was overtaken no longer edits the card with older news. A channel that refuses a
card is no longer asked again every few seconds while another channel's card is held by another job.
