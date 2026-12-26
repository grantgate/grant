---
'@grantgate/expression': patch
'@grantgate/server': patch
---

The server no longer keeps templates that are too long to be read, and a template that had not been rendered no
longer holds its text, and its filter arguments, as one piece for each character. A published version range
with a number past 9223372036854775807 is only warned of in a transfer.
