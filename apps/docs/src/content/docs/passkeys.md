---

title: Passkeys and step-up
description: Which changes need a passkey confirmation, how to add a passkey, and what to do when one is lost.
---

Some changes need you to confirm that it is you, now, with a passkey. This is called step-up. It covers:

- approving a configuration change that can affect a protected environment;
- starting, approving or rejecting a run in a protected environment, or of an action or environment with a
  step-up guard;
- making someone an owner or admin of an organization, by changing their role or inviting them as one
  (lowering a role needs none);
- making someone `project_admin` of a project, or for longer than they are one
  (`PUT /api/v1/projects/{project}/access/{userId}`). Another role, or taking roles away, needs none;
- setting or deleting a [secret a project keeps](/connectors/http/#secrets-a-project-keeps) under a name
  that can reach a protected environment;
- setting the secret of the [older release route](/older-release-route/);
- loosening who may use a [connection](/connections/#changing-a-limit): every project, one project more, or
  protected environments only turned off.

Cancelling a run needs none: whoever asked for it, a project admin or an organization owner or admin can stop
one that waits for approval without a passkey.

A confirmation counts for 5 minutes. In the dashboard, choose **Confirm with your passkey** where a change is
refused: the same request is then sent again. Signing in with a passkey counts too. Signing in with GitHub,
Google or another provider does not, however recently, because a provider can sign you in without asking
anything.

## Add a passkey when you join

Open **Passkeys** from the menu and add one, and one more on a second device so that losing a device does
not lock you out. The first passkey needs a sign-in from the last 5 minutes. After that, adding, renaming and
removing one needs a passkey confirmation.

Do this as soon as you join. Until you have a passkey, your account is only as safe as your sign-in with the
provider: someone at your unlocked browser, where the provider signs you in without asking, can sign out, sign
in again, add a passkey of their own and confirm with it. Once you have one, they cannot add another. Owners:
ask each new member to add a passkey.

## When a change is refused

| Code                       | What it means                                  | What to do                        |
| -------------------------- | ---------------------------------------------- | --------------------------------- |
| `auth.step_up_required`    | No passkey confirmation in the last 5 minutes. | Confirm with your passkey.        |
| `auth.passkey_required`    | You have no passkey yet.                       | Add one, then confirm with it.    |
| `auth.passkey_unavailable` | This server cannot take passkeys.              | Ask whoever runs Grant to fix it. |

## Servers without passkeys

Passkeys are off with `GRANT_AUTH_PASSKEY=false`, and browsers refuse them where `GRANT_BASE_URL` is plain
`http` (other than `localhost`) or an IP address. There is no other way to step up, so on such a server every
change listed above is refused: no protected environment can be published, nobody can be made an owner or
admin, nobody can be made `project_admin` over the access route, and no limit of a connection can be
loosened. Grant says so when it starts.
Serve Grant over `https` on a host name, with passkeys on.

## A lost passkey

Confirm with your other passkey, and remove the lost one on the **Passkeys** page. That also withdraws the
confirmation of your other sessions, those the lost passkey signed in included: they can no longer confirm with
it, and confirm again only with a passkey you still have. A change already being saved at the moment of removal
can still go through. It does not sign them out. Where someone else may have
used it, have whoever runs Grant end your sessions with the last statement below.

With no passkey left, someone who runs the server has to reset the account in the database. This removes the
person's passkeys and signs them out everywhere; after their next sign-in they can add a first passkey again.
Check who is asking first.

Find the account. Grant stores addresses in lower case, so write it that way:

```sql
SELECT id, email FROM auth_user WHERE email = 'person@acme.example';
```

Go on only when exactly one row came back: with none, the statements below would do nothing and look as if they
had worked. Put that row's `id` in them.

```sql
DELETE FROM auth_passkey WHERE user_id = 'the id from above';
DELETE FROM auth_session WHERE user_id = 'the id from above';
```

Organization owners cannot do this from the dashboard.
