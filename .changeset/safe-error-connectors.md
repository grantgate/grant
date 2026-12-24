---
'@grantgate/connector-sdk': patch
'@grantgate/connector-github': patch
'@grantgate/connector-google-chat': patch
'@grantgate/core': patch
---

What members read about a failed connector call changes. A `ConnectorError` no longer repeats a provider's response body, or the message of another error, in connection test results, stored failures and logs: it names the HTTP status or gives Grant's own explanation, and says how to fix it. A refused GitHub dispatch names a missing ref, a workflow file GitHub cannot read, a disabled workflow, too many inputs, and which input is wrong, never a value. An unexpected error in one connection check no longer ends the test: the checks already found are kept, that one gets a fixed sentence, and its class is logged. A Google sign-in that fails because Google is down no longer advises a new key, and a secret with a line break is now named as the cause. A GitHub or Google answer that cannot be read is not quoted either, a Google sign-in limit or timeout is retried with the same key, and a request that is too large says to send less. Where a provider may have acted, the advice starts with looking there: when Grant cannot find the run of a dispatch, it always says to check the provider before running the action again. For connector authors, `ConnectorError` accepts the thrown value as `cause` and has `amended`, and `saidOf`, `checkFailure` and `classNameOf` are exported.
