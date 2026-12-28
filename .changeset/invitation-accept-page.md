---
'@grantgate/web': patch
'@grantgate/server': patch
---

An invitation link opens a page that shows what the invitation offers, signs the person in when needed and accepts it on one button; after joining, the person lands in that organization. The page sends `Referrer-Policy: no-referrer` and `Cache-Control: no-store`.
The page reads the offer again for whoever is signed in now, and forgets what happened as someone else.
The page reads the offer once and keeps it; an accept whose answer was lost still lands if the membership was written; an already-member link forgets the token at once; and a view whose sign-in is not known offers Try again.
