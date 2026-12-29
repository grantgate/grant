---

title: Passkey
summary: Whoever starts or approves a run here first proves with a passkey that it is them.
related: [environment.protected]
---

Grant asks for the passkey when someone starts a run, approves one or rejects one, and takes a proof from the last five minutes. Signing in with GitHub or Google is not enough: a provider can sign a person in without asking them anything.

A [protected](environment.protected) environment always asks. Turn this on where you want the passkey without the rest of protection. An action can ask for it too.

Everyone who runs, approves or rejects here needs a passkey of their own. They add one on the Passkeys page. Where this Grant has passkeys turned off, a run that asks for one is refused.

**Example:** Staging is not protected but holds real customer data, so it asks for a passkey. A run there starts without waiting for anyone, once its starter has confirmed.
