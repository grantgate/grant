---
'@grantgate/ui': patch
'@grantgate/web': patch
'@grantgate/server': patch
---

Grant has its logo: a squared G with a line running out of it, in the dashboard, on the sign-in and setup pages,
and in the documentation site. The dashboard now has a tab icon, a home-screen icon and a web manifest, and the
browser's own bars take the colour of the chosen theme. The server answers 404 for an unknown address under
/api, /hooks and /internal, and for a file of the dashboard that is not there, where it used to answer with the
dashboard's page.
