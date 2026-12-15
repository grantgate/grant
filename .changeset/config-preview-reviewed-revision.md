---
'@grantgate/server': patch
---

Check approval previews against the server's stored draft and its reviewed ETag, not a document sent back by the browser. Reject stale preview requests.
