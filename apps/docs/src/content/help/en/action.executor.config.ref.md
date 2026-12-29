---

title: Branch of the workflow
summary: The branch whose copy of the workflow file GitHub runs.
related: [action.mapping, action.executor]
---

GitHub runs the file as it is on this branch. The release's tag is not the branch: pass it to the workflow as an input, under [what is sent](action.mapping).

Naming a branch means an older tag can still be deployed after the workflow has changed.

Left empty, it is the default branch written on the project's source for that repository, or else the repository's own.

**Example:** `main`
