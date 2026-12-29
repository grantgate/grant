---

title: Waiting for approval
summary: A change that can affect a protected environment needs a second person before it is published.
related: [revision.publish, environment.protected]
---

It counts when the change touches a [protected](environment.protected) environment, the actions that run there, the rules about them or the release types they ship. While such an action ships a release type, adding or removing any release type, or changing which tags one takes, counts too.

While any environment is protected, a change to channels, routing or cards counts too, and so does a new default channel or time zone. So does a change to variables, secrets, sources or the project's slug while an action can run in one.

Someone else who can publish (a Builder, a Project admin, or an owner or admin) approves it or sends it back with what to change. Whoever wrote or sent the draft cannot approve it, and nothing turns that off. So a project needs two people who can publish.

While it waits, the draft cannot change. **Withdraw to edit it** brings it back. Approving asks for a [passkey](access.passkeys).

**Example:** you raise Production from 1 approval to 2. A colleague reads the change and approves it.
