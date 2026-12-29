---

title: Where it posts
summary: The space the Chat app posts to, or the secret that holds a webhook URL.
related: [channel.mode, channels]
---

**As the Chat app:** the name of the space, such as `spaces/AAAA`, from the space's address in Google Chat. A test of the connection says whether the app is in it.

**Through a webhook:** the **name** of a secret of the connection, such as `RELEASE_HOOK_URL`, and not the URL. A webhook URL lets anyone who has it post to the space, so it is kept with the connection's secrets, which are not shown again. Add the URL there under that name first.

The secret's name is upper-case letters, digits and `_`, starting with a letter.

**Example:**

```
RELEASE_HOOK_URL
```
