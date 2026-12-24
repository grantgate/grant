---
'@grantgate/server': patch
---

Startup, background jobs, scheduled tasks and connection tests no longer log, store or show the text of a driver, network or library error, which can quote a query and its bound values. Logs carry class names and a known error code; job rows and connection results, which members can read, carry a fixed sentence with that code. Errors that Grant words itself keep their text, and the server's logger writes any error given to it as `err` this way. Errors already stored are not changed. A connection secret that cannot be opened is now logged with its reason, so a damaged secret can be told from a database outage, and more certificate error codes are written.
