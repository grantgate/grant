---

title: Actions
summary: An action is a button on a release, such as "Deploy to staging". It says where it shows, what it runs and who may press it.
related: [action.availability, action.inputs, action.executor, environments]
---

Pressing a button asks for a **run**. Grant checks the rules and the people first, then runs what the action names and records how it ends.

An action has:

- [where it is offered](action.availability): which releases and [environments](environments);
- [what it asks](action.inputs) the person pressing it;
- [what it runs](action.executor) and [what it sends](action.mapping);
- who may run and approve it, and what holds it back. Unless it says otherwise, deployers and project admins run it, and owners and admins of the organization.

**Example:** "Deploy to production" is offered on ready releases of the type Production, asks for nothing, starts the workflow `deploy.yml` and waits for one approval.
