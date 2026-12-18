---
"@grantgate/core": patch
"@grantgate/db": patch
---

Reject invalid run token expiry values during authentication. Recheck the observed deadline after decoding a callback event, and reject events on completed runs when their finish time cannot be established. SQLite and D1 write canonical UTC ISO deadlines and retain support for legacy timestamps with explicit timezones and valid calendar dates without extending their lifetime.

Grant's supported writers already use ISO timestamps. For direct database integrations, write UTC ISO timestamps without leading or trailing whitespace (for example, `2030-01-01T12:00:00.000Z`). Let affected runs finish before upgrading if those integrations wrote padded timestamps, RFC 1123 dates, or other unsupported deadlines. No migration rewrites existing deadlines.
