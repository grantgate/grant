# Examples

Anonymized projects in the export format. Each is tested: it imports, publishes, and posts its release cards
(`apps/server/src/examples.test.ts`).

| File             | What it shows                                                                                     |
| ---------------- | ------------------------------------------------------------------------------------------------- |
| `acme-web.json`  | A web app released by tag, shipped with one button.                                               |
| `acme-app.json`  | A mobile app with two buttons, an update and a store build, and rules that recommend one of them. |
| `acme-shop.json` | One repository with a web and a mobile release type, told apart by the tag. Cards in Thai.        |

To try one, open the dashboard's Import page and choose the file. It asks for a GitHub connection, a Google
Chat connection and the space to post to.

Publishing warns that the actions send no `grant_context`, so only github.com can tell which workflow run was
started. Acknowledge the warning, or add a `grant_context` input to your workflow and turn
`includeGrantContext` on.
