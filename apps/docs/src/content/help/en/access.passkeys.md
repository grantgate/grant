---

title: Passkeys
summary: A passkey signs you in without a provider, and proves it is you where Grant asks.
related: [environment.policies.stepUp, access.members]
---

Grant asks you to confirm with a passkey to:

- start, approve or reject a run in a protected environment, or one that an environment or action asks it for;
- approve a change that can affect a protected environment;
- set the secret of the older release route;
- make someone a Project admin, an owner or an admin.

A confirmation counts for 5 minutes. Signing in with GitHub or Google is not one.

Add one on each device you use. Your first needs a sign-in from the last 5 minutes. After that, adding, renaming and removing one needs a confirmation with a passkey you have.

Where a device is lost, confirm with another passkey and remove the lost one. If every device with one of your passkeys is lost, whoever runs Grant has to reset your account in the database.

Passkeys need https (or localhost) and a host name.

**Example:** one passkey on your laptop and one on your phone.
