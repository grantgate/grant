---
'@grantgate/connector-http': minor
---

Read and check the `http.request` executor's settings: method, path, headers, auth (`bearer`, `basic`, `header`), content type, timeout, success statuses, and the JSON Pointers for the run reference and links. A path can only be added under the connection's base URL, headers cannot set what Grant sets or change how the answer is read, secrets are refused outside headers and auth, and a run reference or link from an answer is kept only when it is safe and holds nothing Grant sent. No request is sent yet.
