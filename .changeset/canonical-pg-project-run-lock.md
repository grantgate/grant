---
"@grantgate/db": patch
---

Use the canonical PostgreSQL project UUID for the run transaction lock so alternate spellings cannot split admission and release writes across different locks.

Canonical lowercase, hyphenated UUIDs keep their existing lock keys. Before a rolling upgrade, ensure all writers use those IDs. If any older writer can pass a noncanonical project UUID, stop those writers before starting the upgraded ones.
