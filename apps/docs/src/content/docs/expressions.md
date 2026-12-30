---

title: Expressions
description: The language of conditions in rules, visibility and routing, and where it differs from CEL.
---

A condition is written in [CEL](https://github.com/google/cel-spec/blob/master/doc/langdef.md), the Common
Expression Language. Grant evaluates one for the `when` of a rule or a route, and for when an action or an
input is shown. Text in cards and requests is filled in with `{{ path }}` templates instead, which run no
expressions.

Publishing says what is wrong with a condition, where it can tell. When one cannot be evaluated all the same,
a rule still disables what it names to disable or hide, shows its warning and requires its approval, but
recommends nothing; an action is hidden; an input is shown; and a route sends nowhere.

## What Grant adds

- `pathsChanged("apps/api/**")`: whether the release changes a path that the glob matches.
- `text.glob("release/*")`, `semver(tag)`, `semverCompare(a, b)`, `semverSatisfies(tag, "^1.2.0")` and
  `timeOfDay(now, "Asia/Bangkok")`.
- On text: `trim`, `split`, `replace`, `substring`, `indexOf`, `lastIndexOf`, `lowerAscii` and `upperAscii`;
  on a list of text, `join`.
- On bytes: `json()`, `hex()`, `base64()`, `string()` and `at()`.

`matches()` runs on [RE2](https://github.com/google/re2/wiki/Syntax), so it has no backreferences and cannot
take exponential time.

## Where a release is deployed

`release.deployments.<environment>` holds the `status`, `runNumber` and `finishedAt` of the release in one
environment, and `release.succeededEnvironments` lists the environments whose `status` is `succeeded`. Grant
tells them from the release's runs that were, or may have been, sent; a run of an action that does not deploy
to its environments is passed over.

- All three are null where this build of the release has not been. That an earlier build was there does not
  count, and after it was, the environment is null until this build goes there again.
- The run that happened last says what the environment is. Where an action that can still be run there has,
  for this build, a run there that did not succeed and none since, the environment is that run's: run that
  action again to clear it.
- A run that goes on has no `finishedAt`.
- Once an action is removed or renamed, Grant cannot tell whether it deployed anything: its successes no
  longer count, while its runs that did not succeed still do.

To hold something back until an environment has the release, ask whether its status is not `"succeeded"`.

## What is not recorded yet

Grant does not record these facts of a release yet: `release.changedPaths`, `release.pullRequests` and
`release.commit.message`. Publishing says so of a condition that reads one, `pathsChanged()` among them.

## Recipes

### In a rule, or for when a button is shown

These read the release, the project, the environment and the time.

| To ask whether                | Write                                                                                   |
| ----------------------------- | --------------------------------------------------------------------------------------- |
| this is a new major or minor  | `release.version.patch == 0`                                                            |
| it is a prerelease            | `release.version.prerelease != null`                                                    |
| the version is of major 2     | `release.version.major == 2`                                                            |
| it is 2.4 or later, below 3   | `semverSatisfies(release.version.raw, ">=2.4.0 <3.0.0")`                                |
| the tag is a mobile one       | `release.tag.glob("mobile-v*")`                                                         |
| it is Friday afternoon        | `now.getDayOfWeek("Asia/Bangkok") == 5 && timeOfDay(now, "Asia/Bangkok") >= "16:00"`    |
| a migration is a breaking one | `has(release.fields.migration) && release.fields.migration == "breaking"`               |
| the release is a big one      | `release.changes != null && (size(release.changes) > 50 \|\| release.changesTruncated)` |
| a bot wrote some of it        | `release.authors != null && release.authors.exists(a, a.login == "acme-bot")`           |
| it is more than a week old    | `now - release.createdAt > duration("168h")`                                            |
| it has not been to staging    | `!("staging" in release.succeededEnvironments)`                                         |

A list that a release was told nothing of is null, so ask for `!= null` before looking into it.

### For when an input is shown

These may also read the person, as `actor`, and the other inputs.

| To ask whether     | Write                         |
| ------------------ | ----------------------------- |
| a canary is chosen | `inputs.strategy == "canary"` |

### In a route

A route reads the event, the project and the time.

| To send                        | Write                                                         |
| ------------------------------ | ------------------------------------------------------------- |
| runs that did not succeed      | `event.type == "run.finished" && event.status != "succeeded"` |
| news of protected environments | `event.environment != null && event.environment.protected`    |

## Limits

- A condition may be up to 2,000 characters long, and publishing refuses one that could cost too much over
  the longest lists there can be.
- A list that a condition builds, as with `split()`, `+` or `json()`, may hold up to 10,000 items. A text
  that it builds may hold up to 65,536 characters. No value may be nested more than 256 deep.
- The types in a condition may take up to 262,144 characters to name, where each level of a list or a map
  names all that it holds. A condition written by hand stays far below that: it takes lists or maps nested
  dozens deep, or maps that hold one another as key and as value more than a dozen deep.
- The major, minor or patch number of a version may be no larger than 9223372036854775807.
- A regex may be up to 512 characters long, and may count as no more than about 100,000 steps: `{1000}` writes
  out what it repeats a thousand times, so a regex that repeats a hundred characters or classes, or more, that
  often is too large. The steps are counted from the text, where alternatives that begin alike count each in
  full. A larger regex is refused.
- One evaluation may do about ten million steps of work. Reading a value is about one step, and comparing a
  list or looking through it counts its items each time. Some things cost much more: a search with `matches()`
  counts the size of its pattern at every character, building a text counts its length, and reading a clock in
  a time zone is a thousand steps. A map that is compared, searched with `key in map`, or given to a function
  counts each of its keys every time.
- All the conditions that one start, check before a run is sent, dry run or card asks may do about a hundred
  million steps together, and the search of an input's value by its pattern counts too. Past that, what is left
  cannot be evaluated: a rule blocks, an action is not offered, a route matches nothing, and the message says
  that the conditions of the configuration together take too much for the release. A start that looks for
  approvers asks them again afterwards: each time has that much, and the times together twice that. Where a
  later time finds no room only for that, the start answers `503` and is to be sent again. One that is judged
  from the beginning again, because a time window closed before the run was saved, starts over.
- A glob built from data, as in `release.tag.glob(c.branch + "*")`, is compiled for each different one that
  a text is searched with, and that is charged, as is each search. A text that does not start and end as the
  glob does is not searched, but a glob with `[` in it is compiled even then, as it may be no glob at all.
  About the last thousand patterns and globs are kept compiled, or fewer where they take more than about
  100 MB; one that is compiled again is charged again, for its length and for what its counts write out.
- Over long texts, such as the full messages of 250 changes, a second or third broad `matches()` may be too
  much: search the first line, as in `c.message.split("\n", 2)[0]`, or write patterns that share a part as
  one, with `|`.

A condition past a limit cannot be evaluated. `||` and `exists()` do not get past a limit, as they do past
other errors.

## Where Grant differs from CEL

The first three are on purpose. The rest are what the engine does not have, or does in another way.

- `has(x.y)` is false where `x` is anything but a map, such as text, a list or a time. CEL raises an error
  there.
- `type()`, `cel.bind()` and the optional syntax (`a.?b`, `.or()`) are not allowed.
- Comprehensions nest at most two deep, and an expression that could cost too much is refused.
- A number cannot start with a dot: write `0.5`.
- No field or key can be named `__proto__`.
- A name cannot start with a dot.
- The items of a list or map literal must be of one type.
- `has()` takes a plain path such as `has(a.b.c)`, not one with an index such as `has(a[0].b)`.
- There is no `matches(text, pattern)`: write `text.matches(pattern)`.
- A time or a duration cannot be turned into an `int` or a `string`, nor into its own type again.
- `int()` does not take a `uint`.
- `duration("0")` is refused: write `duration("0s")`.
- `json()` cannot read bytes that were joined with `+`.
- `a == b < c` is read as `a == (b < c)`, not as `(a == b) < c`. Publishing warns of it.
- A duration written before a time, as in `duration("1h") + now`, is taken for a duration. Publishing warns of
  it.
- Text is ordered by UTF-16 units, so characters such as emoji sort before some that CEL puts first.
- Times are kept to the millisecond.
- `getMilliseconds()` of a duration is its whole length in milliseconds.
- A map literal with the same key twice keeps the last value.
- A map literal drops a key named `constructor` or `prototype`.
- A map of the facts with a key named `constructor` cannot be read, except with `has()`.
- A map literal takes a `double` or `null` as a key.
- A whole number outside the range of `int` can be written, or reached by negating or dividing the smallest
  one.
- A time before year 1 or after year 9999 reached by adding to a time, and a sum of durations past the longest
  one, are not errors.
