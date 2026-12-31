---

title: Templates
description: The placeholders that fill in text in cards and in what a run sends.
---

Text in cards, in an action's settings and in the mapping of what a run sends may hold `{{ path }}`
placeholders. A path names a value, and filters after `|` change how it is written. There are no operators,
conditions or loops: those are [expressions](/expressions/).

The filters are `default(value)`, `lower`, `upper`, `trim`, `truncate(length)`, `join(separator)`,
`slice(start, end)`, `json` and `date(style, zone)`.

In a mapping and in settings, a placeholder for a name that is not there, such as a field the release was not
given, stops the run from being sent, unless `default` gives one. A name that is there with no value, such as
`run.reason` when nobody gave a reason, does not: it is sent as an empty text, or as `null` where it is the
whole of a string in a JSON body.

## In a request

| To send                                    | Write                                                             | Gives                        |
| ------------------------------------------ | ----------------------------------------------------------------- | ---------------------------- |
| the tag                                    | `{{ release.tag }}`                                               | `mobile-v1.4.2`              |
| the short commit id                        | `{{ release.commit.shortSha }}`                                   | `9f2c1ab4e`                  |
| who pressed the button                     | `{{ actor.email }}`                                               | `alice@acme.test`            |
| text with values in it                     | `Deploy {{ release.version.raw }} to {{ environment.name }}`      | `Deploy 1.4.2 to Production` |
| the reason, with words where there is none | `{{ run.reason \| default("No reason given") \| truncate(120) }}` | `No reason given`            |
| the first three authors                    | `{{ release.authors \| slice(0, 3) \| join }}`                    | `Alice, Bob`                 |
| a list as JSON                             | `{{ actor.roles \| json }}`                                       | `["deployer"]`               |
| a number                                   | `{{ inputs.percentage }}`                                         | `25`                         |
| two braces as they are                     | `\{{ not a template }}`                                           | `{{ not a template }}`       |

A value that is the whole of the string keeps its type in a JSON body: `25` is sent as a number. A workflow's
inputs and variables are always text.

## With a secret

A secret may stand in the headers and credentials of an HTTP request, and nowhere else. It is read when the
request is sent; wherever the settings are shown before that, it is hidden. The value is the one the project
keeps for the action's connection, or else the connection's own: see
[HTTP connection](/connectors/http/#secrets-a-project-keeps).

| To send        | Write                                    | Gives         |
| -------------- | ---------------------------------------- | ------------- |
| a bearer token | `Bearer {{ secrets.DEPLOY_HOOK_TOKEN }}` | `Bearer ••••` |

## In a card

| To show                     | Write                                                     | Gives              |
| --------------------------- | --------------------------------------------------------- | ------------------ |
| when the run started, there | `{{ run.startedAt \| date("datetime", "Asia/Bangkok") }}` | `2026-12-07 14:05` |

A result title or note reads only what the card of an ended run holds. Names the card does not have, and facts
it has as null, render empty or as a `default` filter’s words. A list or map Grant does not record yet is there
as `[]` or a map, and a `default` filter does not fill it. Validating or publishing warns of either (`CFG-717`).
