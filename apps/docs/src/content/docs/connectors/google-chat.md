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
  and then **Service account email** has to hold that account's address.
- **User token audiences**: for an add-on, see [Mentions](#mentions).

The app's endpoint URL is `https://<your Grant>/hooks/<connection id>`.

A connection that only posts to incoming webhooks needs none of these settings. Each webhook URL is a secret
of the connection, under the name a channel's target gives.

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
This has not been tried against a real Google Workspace add-on. Grant's handling of the token is tested
against a stand-in that signs tokens as Google does, and whether a Chat add-on sends the token at all is not
confirmed.
:::
