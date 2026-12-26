---

title: Expressions
description: The language of conditions in rules, visibility and routing.
---

A condition is written in [CEL](https://github.com/google/cel-spec/blob/master/doc/langdef.md), the Common
Expression Language. Grant evaluates one for the `when` of a rule or a route, and for when an action or an
input is shown.

## Limits

- A condition may be up to 2,000 characters long, and publishing refuses one that could cost too much over
  the longest lists there can be.
- A list that a condition builds, as with `split()`, `+` or `json()`, may hold up to 10,000 items. A text
  that it builds may hold up to 65,536 characters. No value may be nested more than 256 deep.
- The major, minor or patch number of a version may be no larger than 9223372036854775807.
- One evaluation may do about ten million steps of work. Reading a value is about one step, and comparing a
  list or looking through it counts its items each time. Some things cost much more: a search with `matches()`
  counts the size of its pattern at every character, building a text counts its length, and reading a clock in
  a time zone is a thousand steps.

A condition past a limit cannot be evaluated. A rule then still disables what it names to disable or hide,
shows its warning and requires its approval, but recommends nothing; an action is hidden; an input is shown;
and a route sends nowhere. `||` and `exists()` do not get past a limit, as they do past other errors.
