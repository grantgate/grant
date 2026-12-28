---
'@grantgate/web': minor
---

The dashboard can be read in Thai. react-i18next and i18next-icu provide the messages, English is the fallback,
and the language is picked in the person menu or on the sign-in page: the choice is kept in this browser and
wins over the browser's own preference. A browser that prefers Thai starts in Thai; every other browser starts
in English. The page's `lang` follows it from before the first paint, and Thai messages load as their own chunk
only when Thai is used, without showing English first.

Every page, shared state, date and age of the dashboard speaks Thai, and so do the errors it finds by itself.
What the server or a connector answers is shown as it was written, in English.
