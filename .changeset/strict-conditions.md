---
'@grantgate/expression': patch
'@grantgate/server': patch
---

Conditions refuse what they used to read loosely, where a guard could pass that should have refused:

- `int("")` and `uint("")` were 0, `double("0b11")` and `uint("0b11")` were 3, `uint(-0.5)` was 0,
  `double("1e400")` was infinity, and a number past an int's range came through `int()`.
- `timestamp("2026-02-30T00:00:00Z")` was 2 March. A date and time must exist. A datetime input and the
  `date` template filter refuse such a date too.
- A `timestamp()` with microseconds and an offset, or an `int()` with many zeros ahead, was accepted and then
  failed each time. Both are read now, and the year 0000 is refused when you publish.
- `duration("h")` was zero. One longer than 2562047h made a date that nothing compares with, so that
  `!(now + … > x)` held.
- `indexOf`, `lastIndexOf`, `substring` and `split("")` counted an emoji as two characters.
- `getHours(zone)` and the other fields in a time zone depended on the time zone of the machine that read
  them.
- `lowerAscii()` and `upperAscii()` changed letters outside ASCII, which made `ı` compare as `I`.

One of these written as a literal is refused when you publish. `duration()` takes no days: write `168h` for
`7d`, which was accepted and then failed each time. A published expression that is refused now fails when it
is evaluated. A map that an expression builds is returned with plain numbers.

Publishing also warns, without refusing, where an expression means something else than in CEL: `a == b < c` is
read as `a == (b < c)`, and a sum that starts with a duration is taken for a duration.
