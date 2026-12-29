---

title: Office hours
summary: The hours in which runs may start here, and what happens outside them.
related: [environment.policies.approvals, environment.policies.freeze]
---

Set hours for each day of the week, and add holidays, which are closed all day. The first minute of a range counts and the last does not. Times are by the time zone written here, else the project's, else UTC.

Outside these hours, one of two things happens:

- **No run starts**, and nobody can give the approval that would send one, until the hours open. A run ready to be sent when they close fails instead, and has to be started again. One still waiting for approval keeps waiting. Grant cannot override this yet.
- **Ask for an approval**: a run can start, and waits for at least one [approval](environment.policies.approvals). One that needs approvals already needs no more.

A [freeze](environment.policies.freeze) holds a run back whatever the hours say.

**Example:** Monday to Friday, 09:00 to 18:00, asking for an approval outside. A fix at 22:00 can go out once a second person agrees.
