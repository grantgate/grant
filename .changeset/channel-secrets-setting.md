---
'@grantgate/connector-sdk': minor
'@grantgate/connector-google-chat': patch
'@grantgate/core': patch
'@grantgate/words': patch
'@grantgate/server': patch
---

A project can set its own webhook address for its channels through the API. The list of a project's secrets now offers chat connections and says what each keeps (`keeps`: `value` or `address`). An address is set and deleted by a project admin, or an owner or admin of the organization, never by a builder, with a passkey confirmation while any environment of the project is protected. A text that is not a webhook address of the platform is refused with what to copy from where. A connector that declares `webhookSecret` now also says that sentence (`hint`, `words`).
