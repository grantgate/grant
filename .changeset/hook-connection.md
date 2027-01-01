---
'@grantgate/server': patch
---

Answer in chat when the database does not give the connection an event was sent to: after 3 seconds, or at
once where the read fails, the person is told that Grant could not check it just now. This is possible once
the server has read that connection before; otherwise the request is answered 503, to be sent again.

Where the language of a chat space cannot be read, the answer is in the one last seen of it, however long ago,
and in English only where none was.
