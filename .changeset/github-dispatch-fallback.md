---
'@grantgate/connector-github': patch
---

Only retry a GitHub workflow dispatch without `return_run_details` if the original request included it and GitHub explicitly rejected that key. Do not retry on unrelated validation errors or cache them as compatibility failures.
