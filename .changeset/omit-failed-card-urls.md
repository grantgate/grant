---
'@grantgate/card-model': patch
'@grantgate/server': patch
---

Omit links from link blocks and omit images when their URL template fails. Report the template error and show an event title if the card would otherwise be empty or contain only dividers. Inline Markdown is unchanged.
