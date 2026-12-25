---
'@grantgate/server': minor
---

Grant now receives what Google Chat sends to `POST /hooks/{connectionId}`, checking the request before
anything reads its body. A button press starts nothing: the person who pressed is answered privately with a
link to confirm in Grant, or told that the card is out of date. Approving, rejecting and cancelling from chat
are not there yet. A connection takes 600 verified requests a minute, counted before their bodies are read,
and a body must arrive within the 10 seconds a request has. After 60 refused requests a minute from one
address, more are answered 429 without a log line; verified requests are never turned away for them. While
Google's signing keys cannot be loaded, requests are answered 503 and the lines written about one
connection are limited. Behind a
reverse proxy set `GRANT_TRUST_PROXY`, or every request has the proxy's address.
