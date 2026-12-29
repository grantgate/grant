---

title: Protected
summary: Turn it on for a place where a mistake costs something. Every run there then waits for an approval and asks for a passkey.
related: [environment.policies.approvals, environment.policies.stepUp]
---

In a protected environment:

- A run waits for at least one [approval](environment.policies.approvals), and whoever asked for it cannot give it.
- Whoever starts or approves a run confirms with a [passkey](environment.policies.stepUp).
- A start has to be confirmed. For an action with the Danger style, the name of the environment is typed, and a reason.
- Publishing a change of the configuration that can affect the environment waits for another person.

Use it for Production and whatever is like it. Leave it off where people should be able to try things on their own.

**Example:** Production is protected. Mina starts a deploy and confirms with a passkey. The run waits until Sam, who may approve it, agrees.
