---

title: Reason
summary: The words people read with what the rule does, such as why a button is held back.
related: [rule.then, rule.when]
---

Write it for the person at the button: what is wrong, and what to do.

It may hold values in double braces, of the release, the project and the environment, but not the time. Where a reason cannot be filled in, or comes out longer than 300 characters, people read a line that names the rule instead.

**Example:**

```
{{ release.tag }} is a new major version. Read the upgrade notes first.
```
