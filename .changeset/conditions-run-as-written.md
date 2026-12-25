---
'@grantgate/expression': patch
'@grantgate/core': patch
'@grantgate/server': patch
---

**Some conditions were evaluated without their parentheses, and can give another answer now.** Every CEL
expression used to be written out again before it ran, and parentheses that change its meaning were lost on
the way. A rule could let through what it should have refused. Expressions now run as they are written.

Look at rules, action and input visibility, and routing that have:

- parentheses on the right of an operator around one that binds as tightly: `a - (b - c)`, `a - (b + c)`,
  `a % (b * c)`, `a * (b % c)`, `a == (b != c)`, `a < (b < c)`;
- `-( … )` around a comparison, a choice (`x ? y : z`), `&&` or `||`;
- numbers with more than nine decimal places, which were rounded.

An expression whose types only worked without its parentheses is now refused when you publish. An export or
import of a published document that holds one only warns, so that the new draft can repair it; one that does
not parse is still refused. Until you repair it, it fails each time it is evaluated, and then:

- a rule still disables what it names to disable or hide, shows its warning and requires its approval, but
  recommends nothing;
- an action whose visibility fails is hidden;
- an input whose visibility fails is shown, and must be filled in if it is required;
- a route sends nowhere; one that stops still stops the routes after it, and the default channel is not used.

An input's `default.expr` is never evaluated: it is only checked when you publish, where it can now be
refused. Very large numbers, and characters outside the basic plane such as emoji, no longer make an
expression fail to compile.
