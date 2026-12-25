---
'@grantgate/server': minor
---

Publishing now refuses an input whose default a run would be refused for: the wrong type, a choice that is not
offered, a value its validation does not take, or a moment without seconds and a time zone. A project
published with such a default has to correct it in its next publish. Import and export only warn. A default
written as an expression is not judged, nor are a moment's `after` and `before`, which count from the run.
