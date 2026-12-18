---
"@grantgate/db": patch
---

Extend the internal guarded callback result writer to SQLite and D1. A conditional miss returns false without an audit event; a confirmed write and its audit event are atomic and checked against the database clock. This operation requires canonical UTC run timestamps and the supported database schema without custom run or run_event triggers; a database with such a trigger is refused with an error that names the cause. Transport failures may leave the outcome unknown; read the current run before retrying. Existing callback routes and dispatch behavior are unchanged.
