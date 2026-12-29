---

title: Lock
summary: What cannot run while a run of this action is under way, so that two deploys do not cross.
related: [action.rerun, action.guards]
---

A run holds its lock from the moment it is asked for, also while it waits for approval, until it ends. Another run that needs the same lock is refused.

- **One at a time per release and environment** (the usual one): this action cannot run again for that release there.
- **One at a time per release**: nor in another environment.
- **One at a time per environment**: nothing else that holds a lock runs there, whatever the action or release. Use it for a migration.
- **No lock**: it takes no lock, and is not held back by a run that holds the environment. Whether the same release can run again meanwhile is up to [Running it again](action.rerun).

For a release, an action on its own holds back only itself. A **lock group** makes several actions hold one another back for a release, such as two that ship one app. They have to lock in the same way.

**Example:** "Migrate production" locks the environment. While it runs, no run that holds a lock starts in Production.
