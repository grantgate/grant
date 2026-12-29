---

title: What is sent
summary: The values Grant hands to what it runs: inputs of a workflow, or the body of a request.
related: [action.inputs, action.executor, action.executor.config.includeGrantContext]
---

Each row is a name and a value. The value may hold text in double braces, which is filled in for the run:

```
{{ release.tag }}
{{ release.fields.image }}
{{ environment.id }}
{{ inputs.replicas }}
{{ actor.email }}
```

A GitHub workflow takes only the inputs it declares, at most 25 counting `grant_context`, and no two names that make one environment variable.

A secret never goes here. An HTTP action sends secrets in its headers or auth, and a workflow has GitHub's own.

**Example:** the name `release_tag` with the value `{{ release.tag }}`.
