---
'@grantgate/card-model': patch
'@grantgate/db': patch
'@grantgate/server': patch
'@grantgate/core': patch
---

Release card fixes. A channel cut short by a shutdown or a timeout is tried again even when another card could not be recorded. A card posted anew for a deleted one is not posted twice when it could not be recorded, a job that waits does not send an unrecorded card again, a job that has lost a card to another does not post it, and a new build is posted even when the build before it was never recorded. A post the platform refused is still sent later when the database fails briefly. A card left unrecorded by the version before, just before an upgrade, may be posted once more. The card store gains `markCardSend`, which a card job calls before every post; a card lease no longer says what will be sent. A card warning no longer repeats the template engine's words in its message, which carries the code, and gives them in a separate `detail` that is not logged. Card logs keep both the connector's code and the network's, and a card job that fails for good says by class what failed.
