---

title: Environments
summary: The places a release goes to, such as Staging and Production, and what it takes to run an action in each.
---

An action names the environments it runs in. Each run is for one of them, and what is set here for that environment is asked of the run:

- **Protected**, for a place where a mistake costs something.
- **Approvals**, where another person has to agree first.
- **Freezes** and **office hours**, for times when a run cannot start, or needs an approval first.

The order of the list is the order you see them in. Grant does not make a release pass one environment before the next.

An action that names no environment runs without one, so nothing set here holds it.

**Example:** two environments, Staging and Production. Staging has nothing set, so nobody has to approve a run there unless the action or a rule asks. Production is protected, so every run there waits for an approval.
