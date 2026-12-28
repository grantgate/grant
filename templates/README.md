# Built-in project templates

The templates Grant ships with, in the package `@grantgate/templates`. Each is one JSON file in the export
format with `kind: grant.template`: `metadata`, `docs`, `placeholders`, the names of its `secrets` and the
`document`. The API lists them by `metadata.id` with `GET /api/v1/templates`; the dashboard does not yet. A
project is made from one as it is from any export: checked, what it would run read, then created as a draft.

| File                     | What it makes                                                                   |
| ------------------------ | ------------------------------------------------------------------------------- |
| `container-web-app.json` | An image your CI builds: deployed to staging, then to production once approved. |
| `static-site.json`       | A site a workflow publishes from a release, with one button.                    |
| `mobile-expo.json`       | An Expo app: an OTA update or a native build, with rules that recommend one.    |
| `manual-checklist.json`  | A release done by hand, ticked off on the run's page.                           |

To add one:

1. Write its file and add it to `index.js`.
2. Add its row to the table above.
3. Add its entry to `LEFT` in `apps/server/src/templates.test.ts`: the steps of the setup checklist its new
   project leaves not done, which the test compares with.

That test imports and publishes every one, and fails on a file that holds an email address.
