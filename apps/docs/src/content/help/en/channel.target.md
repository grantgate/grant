---

title: Where it posts
summary: The space the Chat app posts to, or the secret that holds a webhook URL.
related: [channel.mode, channels]
---

**As the Chat app:** the name of the space, such as `spaces/AAAA`, from the space's address in Google Chat. A test of the connection says whether the app is in it.

**Through a webhook:** a **name**, such as `RELEASE_HOOK_URL`, and not the URL. A webhook URL lets anyone who has it post to the space, so it is kept as a secret, which is never shown again.

The URL is kept under that name by the project, on its Secrets page, or by the connection, among its secrets. The project's own comes first. The channel can be saved before the URL is set.

The name is upper-case letters, digits and `_`, starting with a letter.

**Never a URL.** A URL, a token or a key written here is refused when the draft is saved, and is not shown again. If one was saved or shared before that, replace the webhook in the chat.

**Example:**

```
RELEASE_HOOK_URL
```
