---

title: What the button asks
summary: Questions put to whoever presses the button, whose answers go into the run.
related: [action.mapping, actions]
---

Each input has a key, a label and a type: text, long text, number, yes or no, one choice, several choices, or date and time. The other types shown are not available yet.

An answer is read as `inputs.<key>` by [what is sent](action.mapping) and by the conditions of other inputs. It is kept with the run, so **do not ask for a secret**.

A default fills the box ahead. "Asked only when" hides a question that does not apply. The checks, such as a pattern or a smallest number, are judged again by the server.

**Example:** a number `replicas`, required, smallest 1 and largest 10, sent as `{{ inputs.replicas }}`.
