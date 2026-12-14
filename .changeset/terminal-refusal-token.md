---
'@grantgate/core': patch
---

Clear the attempt's callback credential and execution deadlines when dispatch ends after the connector confirms the dispatch was not sent. Keep callback credentials for uncertain dispatches that may still report a result.
