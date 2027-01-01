---

title: Secrets of a connection
summary: Values Grant keeps sealed. Once saved they are never shown, only replaced or removed.
related: [secret.name, connections]
---

After saving, the page shows a secret's name, its version, a short fingerprint and when it was set. Not the value.

To change one, type the new value. Leave its box empty to keep what is set. A secret that the kind does not require can be removed.

Some changes of an address need secrets typed again: the base URL of an HTTP connection, and the API URL of GitHub Enterprise Server. Nobody can then send a secret they may not read to an address of their own.

HTTP and Google Chat connections also keep secrets under names you choose: **Add another secret**. A name is upper-case letters, digits and `_`, starting with a letter, and actions and channels use that name.

A project may keep its own value of a name, on its Variables and secrets page: for an HTTP connection, which its runs then use, and for a Google Chat connection its own webhook URL, which its channels then post to. Changing the base URL of an HTTP connection removes those values, after asking you. Deleting a connection deletes them.

**Example:** `DEPLOY_TOKEN` added to an HTTP connection, and written `{{ secrets.DEPLOY_TOKEN }}` in an action's header.
