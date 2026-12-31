---
'@grantgate/words': minor
'@grantgate/config-model': minor
'@grantgate/server': minor
'@grantgate/web': minor
---

What the routes of an export and of an import refuse carries `words`, as do the choices an export is refused for
and a publish refused because the server takes no passkey, so the dashboard says them in Thai. The builder's
draft bar says what became of the draft, when a discard or a save is refused, in the words of the configuration
page. The export page says why a value cannot be left out in whole sentences, so in Thai too. No status, code or
English text of the server changed. `config-model` now exports `valuePlaceholderFault`.

The JSON editor says, before it sends anything, that text with U+0000 or half of a surrogate pair cannot be saved.
A refusal of a draft changed meanwhile says that nothing was done.
