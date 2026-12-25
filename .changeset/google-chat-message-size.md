---
'@grantgate/card-model': patch
---

A Google Chat card is fitted to the 32,000 bytes Chat takes of a message: its lists are shortened first, with
the lines left out counted. Where that is not enough, a header, status or fallback text too long by itself is
cut, and then blocks are removed. Before, only its widgets were counted, so a long card, such as one with many
changes in Thai, could be refused.
