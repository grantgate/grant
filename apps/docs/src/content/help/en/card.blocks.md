---

title: The blocks of a card
summary: A card is a list of blocks, shown top to bottom.
related: [cards, card.releaseTypes]
---

Blocks are a title, a status, text, facts, lists, a folded section, a line, an image, small print, buttons and links.

Words in a block may hold values in double braces, filled in when the card is posted:

```
{{ release.tag }}
{{ release.fields.image }}
{{ environment.name }}
{{ actor.name }}
```

`actor` is who asked for the run. A message about a release has no run, environment or actor.

**Buttons**, where runs are turned on, are on the card of a ready release, and on the message that says how a run ended while the release is still ready. A webhook card has none of these. There is one for each action that can be run then, or for the ones you choose. A button is left off where the action's condition says no or a rule holds it back or hides it. Who may press it, freezes and office hours are looked at only when someone confirms. A chosen action that runs in several environments needs one named.

The card that asks for approval has **Approve** and **Reject**, on a webhook channel too. Each opens the run's page, where a person signs in and decides: nothing is decided in chat.

Words you write are not translated. Passwords and tokens found in a release's values are hidden in chat.

**Example:** a fact with the label "Image" and the value `{{ release.fields.image }}`.
