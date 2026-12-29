---

title: Shown only when
summary: A condition that has to be true for the button to be offered, written in CEL.
related: [action.availability, actions]
---

The condition reads what is known of the release and the environment. Where it is false the button is not there, and a request for that run is refused.

It can read, among others:

```
release.tag
release.version.major
release.fields.route
environment.id
environment.frozen
```

Join conditions with `&&` (and) and `||` (or), and compare with `==`, `!=`, `<`, `>=` and `in`. Text is written in quotes.

To hold an action back and say why, write a rule instead: a hidden button explains nothing.

**Example:** only releases meant for the public route:

```
has(release.fields.route) && release.fields.route == 'public'
```
