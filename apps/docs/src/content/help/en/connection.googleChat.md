---

title: Google Chat connection
summary: Posts cards to Google Chat: as your Chat app, or through incoming webhooks only.
related: [channel.mode, channel.target]
---

It can be set up in two ways.

**Incoming webhooks only.** No settings and no key. Add each space's webhook URL as a secret, under the name a channel gives. The connection then shows **working, with problems**: what is missing is only for buttons and replies. A project can also keep URLs of its own under such names, on its Secrets page, and its own comes before the connection's.

**The Chat app.** You need a Google Chat app set up in Google Cloud.

- **Signer:** the Service Account Email on the Chat API configuration page. A Chat app that is not an add-on uses `chat@system.gserviceaccount.com`, and also needs **Audiences**: its Cloud project number.
- **Service account key:** the JSON key of the account that posts. Its PEM key works too, with **Service account email** filled in.
- **Endpoint URL:** shown here once the connection is added. Give it to the Chat app, so that a button press reaches Grant. Google has to reach it over https.

The app also has to be added to each space it posts to.

**Example:** one connection with the secret `RELEASE_HOOK_URL` for a team's space, and a channel that posts there through the webhook.
