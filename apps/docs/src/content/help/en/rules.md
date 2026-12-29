---

title: Rules
summary: A rule says what Grant tells people about a button before anyone presses it, for the releases its condition matches.
related: [rule.when, rule.then, rule.appliesTo]
---

Without rules a button is offered as its action says, to every release alike. A rule can [recommend](rule.then) one, warn about one, hold one back, hide one or ask for an approval.

Every rule that matches applies. Where two say different things about a button, the stronger one holds: hidden before held back, and held back before warned. One rule never loosens what another asks.

Only for recommending does the order count: the first rule that matches and recommends decides, for each environment. Where its action cannot be run there, nothing is recommended.

A rule is the same for everyone. To say who may press a button, use the [action](action.guards).

**Example:** "A patch can go out without staging": when `release.version.patch > 0`, recommend "Deploy to production".
