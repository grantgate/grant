---

title: Google Chat connection
description: Post release cards to Google Chat, and answer who mentions the app.
---

A Google Chat connection posts Grant's cards to spaces, and receives what people do with them: button
presses, mentions and the app being added to a space. It works with a Google Workspace add-on or with a
Chat app that is not one.

## Create a connection

- **Signer**: the Service Account Email on the Chat API configuration page, or
  `chat@system.gserviceaccount.com` for a Chat app that is not an add-on.
- **Audiences**: for a Chat app that is not an add-on, its Cloud project number, and only that. For an
  add-on, leave it empty: Grant then expects the connection's endpoint URL.
- **Service account key**: the JSON key of the service account that posts as the app. Its PEM key works too,
  and then **Service account email** has to hold that account's address. Google Cloud may refuse to make one:
  see [If Google refuses to create the key](#if-google-refuses-to-create-the-key).
- **User token audiences**: for an add-on, see [Mentions](#mentions).

The connection's page shows the app's **Endpoint URL**, `<GRANT_BASE_URL>/hooks/<connection id>`, with a
button to copy it. Paste it into the Chat API configuration as the app's HTTP endpoint URL. Google has to be
able to reach it over https.

A connection that only posts to incoming webhooks needs none of these settings, and no key. Each webhook URL
is kept under the name a channel's target gives, by the connection or by a project (see
[Webhook URLs](#webhook-urls)). A webhook cannot receive presses, so a card posted through one has no action
buttons, only links such as the one that opens the release.

## If Google refuses to create the key

Google Cloud organizations created on or after 3 May 2024, and some created shortly before, by default let
nobody create a service account key: the console says "Service account key creation is disabled". The
organization policy behind it is `iam.disableServiceAccountKeyCreation`, or its newer form
`iam.managed.disableServiceAccountKeyCreation`; either or both may be enforced. Grant needs a key to post as
the app.

An **Organization Policy Administrator** (`roles/orgpolicy.policyAdmin`) can make an exception for the one
project that holds the app. In the Google Cloud console:

1. Open **IAM & Admin**, then **Organization policies**, and pick that project.
2. Open the policy that is enforced, and click **Manage policy**.
3. Choose **Override parent's policy**, add a rule with **Enforcement** off, and click **Set policy**.
4. If both forms of the policy are enforced, do the same for the other.

A change can take 15 minutes to apply. Then create the key, paste it into the connection, and delete the
downloaded file: keep the key only in Grant. The exception can be removed afterwards. The policy stops new
keys from being made, not the ones already made from working. See Google's
[organization policy guide](https://docs.cloud.google.com/organization-policy/apply-policies).

## Webhook URLs

A channel that posts through a webhook never holds the URL: its target is a name, such as `RELEASE_HOOK_URL`.
The URL is kept under that name in one of two places:

- **By the project**, on its Secrets page (**Configure**, then **Variables and secrets**). Each project keeps
  URLs of its own, through any Google Chat connection it may use, so one connection can serve many projects.
- **By the connection**, among its secrets, for every project that posts through it.

A project's own URL comes first. The connection's is used only where the project keeps none.

**What a target may be.** For a webhook channel the name of a secret, and for a Chat app channel a space name
such as `spaces/AAAA`. Anything else that is newly written is refused, when a draft is saved and when a project
is imported, and is not repeated in the answer. A URL, or a part of one, also stops a publish (`CFG-611`).

A configuration from before this rule goes on working as it is read. One that holds a URL cannot be published
again until the target is changed, and one with another wrong shape publishes with a warning (`CFG-721`), its
channel getting no cards. The Channels page, revision history and the read-only views of the configuration do
not show such a target, and an export leaves it out. If it was part of a webhook URL, replace that webhook in
Google Chat: old revisions still hold it.

**Who can set a project's URL.** A project admin of the project, or an owner or admin of the organization, and
nobody else: whoever writes the URL decides where the project's release cards go. While any environment of the
project is protected, they also confirm with a [passkey](/passkeys/). A builder writes the name in the
channel, and sees who can set the URL.

**Keeping it safe.** Whoever has a webhook URL can post to its space. Grant never shows one again. Deleting it
in Grant does not revoke it: to stop a URL from working, remove the webhook in Google Chat.

**Before and after publishing.** A channel can be saved and published before its URL is set, with a warning
(`CFG-720`). A publish that would newly post to a project's URL while an environment is protected says who set
it, and is confirmed on its own (`CFG-719`). A test of the connection also checks the URLs projects keep for
published channels, and names the project and the channels of one that is not a webhook URL, never the URL.

`PUT` and `DELETE /api/v1/projects/{project}/secrets/{connectionId}/{name}` set and delete a project's URL,
as they do its other secrets. Both are for a person signed in to Grant: a token, such as a CI token, cannot
use them.

## Buttons

A button press opens a page in Grant, where the person signs in and confirms. No setting on this page changes
that.

## Mentions

Mention the app to ask what is ready to release. Only the person who asked sees the answer. Grant shows
releases only when it knows who that is: a member of the organization, by the email in a token Google signed
for them, of a `gmail.com` or Google Workspace address.

An add-on's event can carry such a user ID token. Grant uses it only when its audience is listed in
**User token audiences**. The audience is the add-on's **OAuth client ID**:

- In the Google Cloud console, open the add-on's project, then **Google Workspace Marketplace SDK** and its
  **HTTP Deployments** tab. The **Authorization Resource** section shows the OAuth Client ID.
- Or run `gcloud workspace-add-ons get-authorization`.

:::danger
Take the value from one of these two places, never from a log. Grant logs the `aud` of a token it did not
accept. That value came in the request's body, which Google Chat does not sign, so it may belong to another
app, and listing it would let that app's ID tokens prove who someone is. Use the logged value only to see that
it is the same as your add-on's client ID, and never add one that differs.
:::

Google puts the address in the token only when the add-on asks for the
`https://www.googleapis.com/auth/userinfo.email` scope.

Without a token Grant accepts, cards and buttons work the same, and a mention is answered with a link to Grant
and "Grant cannot tell from this message who you are". Where an add-on's token is missing or holds no address,
or its audience is not listed, the answer also says what an administrator can check. It leaves that out for an
address that is neither `gmail.com` nor of a Google Workspace domain, where no setting helps. A Chat app that
is not an add-on has no user token, so its mentions always get this answer.

:::caution
With a real Google Workspace add-on, Grant accepts and answers the events Google signs, but the user ID token
has not been tried. Grant's handling of it is tested against a stand-in that signs tokens as Google does, and
whether a Chat add-on sends the token at all is not confirmed.
:::
