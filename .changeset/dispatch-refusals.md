---
'@grantgate/core': patch
'@grantgate/connector-github': patch
'@grantgate/server': patch
---

A provider's `4xx` ends a send as `dispatch_failed`, and frees the run's lock, only when it is a plain
refusal: 400, 401, 402, 403, 404, 405, 406, 407, 410, 411, 412, 413, 414, 415, 421, 422, 426, 428, 429, 431
or 451. Before, any `4xx` did, though a proxy's 408, or a 409 for what is already under way, may follow a run
that did start. Such a run now stays `queued` with its lock, the `error` event in its history says what was
answered, with `providerStatus`, and it is settled as any send whose answer was lost: by the executor's search
where it has one, a report, its time limit, or a person's cancellation. GitHub's connector words a refusal of
the workflow only for a plain one.
