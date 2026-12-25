---
'@grantgate/core': patch
---

`announceRelease` with a `manual` source only creates a release. A send for one that is there is compared by
the values it gives: a ready one answers `unchanged` where they all agree, and anything else is refused with
`release.exists`. One still building from an earlier send takes what it lacks, never replacing a value. An
announcement from elsewhere that writes to a release made by hand takes it over.
