---
'@grantgate/server': minor
---

The dashboard has a confirm page for chat links (`/l/{token}`). It shows the action, the environment, the
release and who will be recorded as asking, and starts the run only when the person confirms, with the typed
confirmation and reason the action asks for. It returns to the link after sign-in, including a fresh sign-in
for step-up. Actions with inputs cannot be confirmed there yet.
