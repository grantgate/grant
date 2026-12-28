---
'@grantgate/web': minor
---

The dashboard can be read in Thai. react-i18next and i18next-icu provide the messages, English is the fallback,
and the language is picked in the person menu or on the sign-in page: the choice is kept in this browser.
For now Thai is picked by hand, until the remaining pages are translated. The page's `lang` follows it, and
Thai messages load as their own chunk only once Thai is used.

The frame, sign-in page, shared states, dates, ages and error notes now speak Thai too.

The Overview page is the first page translated whole.
