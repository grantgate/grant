---
'@grantgate/expression': minor
'@grantgate/core': patch
---

Conditions are held to the same size bounds at much less cost: what a condition is given is walked without
building a path for every value, and the rules asked of one release and environment walk it once between them
(`conditionsOn`).
