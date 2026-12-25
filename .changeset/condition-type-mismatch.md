---
'@grantgate/expression': patch
'@grantgate/core': patch
'@grantgate/server': patch
---

Publishing now warns of a condition that compares two types, such as `release.version.major == "1"`, which is
never true, so that a rule that disables an action silently never applies. `!=` between two types is never
false, `<` and `>` between them fail, and `in` is never true over a list of another type, nor over a map for
a written number or a call that gives one. The warning says what type each side has, and of a number compared with a whole number in quotes,
to write it without them. Nothing is said where a type is not certain (a JSON field, a field that the release
types of the action give different types) or of a comparison with `null`. `comparisonsOf` in the expression
package lists what a condition compares with what.
