---

title: Then
summary: What a matching rule does to the buttons you tick.
related: [rule.when, rule.reason, rules]
---

- **Recommend** one action: its button is shown as the main one. A Danger button stays as it is.
- **Warn on**: whoever presses it sees the reason and confirms by typing the environment's name, or the release's tag, and gives a reason of their own. A warning holds nothing back: whoever confirms goes on.
- **Hold back**: the button is shown and cannot be pressed, and a run asked for in another way is refused.
- **Hide**: the button is not shown.
- **Require approval for**: a run needs at least one [approval](action.guards.approvals).

A rule needs at least one of these. Prefer holding back to hiding: people then see why.

A rule is judged again when a run is sent, so one that has started to match can still stop a waiting run.

**Example:** warn on "Deploy to production" when the release opens a new major version.
