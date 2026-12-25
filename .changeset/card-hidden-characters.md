---
'@grantgate/card-model': patch
---

A value on a card no longer carries characters that are not seen, such as controls, zero-width spaces and
bidirectional overrides, so what is read is what is copied. In the plain text Google Chat shows, which is the
notification summary of a card and the answer to a person, an address no longer becomes a link.
