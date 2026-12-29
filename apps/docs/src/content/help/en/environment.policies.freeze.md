---

title: Freezes every week
summary: A stretch of time that comes back every week, in which no run starts in this environment.
related: [environment.policies.freezeDates, environment.policies.businessHours]
---

While a freeze is on, no run starts here, and nobody can give the approval that would send one. A run that waits can still be rejected or cancelled. Grant cannot override a freeze yet.

A run that was approved before the freeze but not sent yet is judged again, and fails instead of being sent. What your CI is already running goes on.

Give a freeze the day and time it starts and ends, and a reason: people read the reason when they are turned away. One freeze lasts 14 days at most. Times are by the freeze's own time zone, else the project's, else UTC.

For a holiday or a launch that does not come back every week, use [dates](environment.policies.freezeDates).

**Example:** Friday 18:00 to Monday 08:00 in `Asia/Bangkok`, with the reason "Weekend".
