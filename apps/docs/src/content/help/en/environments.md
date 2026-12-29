---

title: Environments
summary: The places a release goes to, such as Staging and Production, and what it takes to run an action in each.
related: [environment.protected, environment.policies.approvals, environment.policies.stepUp, environment.policies.freeze, environment.policies.businessHours]
---

An action names the environments it runs in. Each run is for one of them, and what is set here for that environment is asked of the run:

- [Protected](environment.protected), for a place where a mistake costs something.
- [Approvals](environment.policies.approvals), where another person has to agree first.
- [Passkey](environment.policies.stepUp), where whoever runs or approves has to prove it is them.
- [Freezes](environment.policies.freeze) and [office hours](environment.policies.businessHours), for times when a run cannot start, or needs an approval first.

The order of the list is the order you see them in. Grant does not make a release pass one environment before the next.

An action that names no environment runs without one, so nothing set here holds it.

**Example:** two environments, Staging and Production. Staging has nothing set, so nobody has to approve a run there unless the action or a rule asks. Production is protected, so every run there waits for an approval.
