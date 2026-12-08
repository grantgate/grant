---
'@grantgate/card-model': minor
'@grantgate/expression': minor
---

Render cards. `renderCard` turns a card template and an event's context into a platform-neutral card: markdown-lite from the builder's own text only, every interpolated value as plain text, empty values left out, grapheme-aware limits, at most five buttons behind "More actions", https-only links whose host a value can never change, and values in a URL percent-encoded. `validateCardTemplate` checks blocks, properties and templates at publish. The Google Chat (cardsV2) and Slack (Block Kit) renderers escape every value for their platform, encode button payloads, support webhook mode, and fit each card into the platform's limits in a fixed order that never removes the header, status, buttons or the link back to Grant. Default cards for all six events are included, written in the channel's locale (`defaultCards`). The `card` template context gains `recommendations`, `approval`, `result`, `freeze` and `item`, and `parseTimestamp` reads RFC 3339 timestamps by the same rule as the `date` filter.
