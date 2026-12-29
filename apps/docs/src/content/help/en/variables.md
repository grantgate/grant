---

title: Variables and secrets
summary: Values your actions, rules, routes and cards share, and the names of the secrets they read.
related: [variable.key, secret.name]
---

A variable is a value you write once and read in many places, such as the address of your shop. Change it here and publish: cards, routes, rules and new runs read the new value. A run started before that still sends the old one.

In words that are filled in, such as what an action sends or what a card says, write it in double braces. In a condition, write it bare:

```
{{ project.vars.STORE_URL }}
project.vars.STORE_URL
```

A variable is **not secret**: everyone in the organization can read it, and every revision keeps it. A password, token or key is a [secret](secret.name).

A project takes at most 100 variables. Each shows what reads it, so you know what a change reaches.

**Example:** a variable `STORE_URL`, read by the link on a release's card and by the body of a deploy request.
