---

title: Where it applies
summary: The release types and environments a rule looks at, before its condition is asked.
related: [rule.when, rules]
---

With no release type ticked, the rule looks at every type. With no environment ticked, it looks at every environment, and at runs that have none.

With environments ticked, it does not apply to an action that runs without an environment.

A condition that reads `environment` cannot be answered where there is no environment, and then [counts against its buttons](rule.when). Tick the environments to keep it from those.

**Example:** release type Production and environment Production, for a rule that says nothing about staging.
