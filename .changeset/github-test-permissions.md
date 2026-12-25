---
'@grantgate/connector-github': patch
'@grantgate/connector-sdk': patch
'@grantgate/server': patch
---

Testing a GitHub connection now says whether the App may run workflows: it fails an App that does not ask for
Actions: Read and write, and names the accounts that have not yet approved it, with what to do. Nothing is
started. An installation on an enterprise account, which is given no repositories, is left out of this. The
fake GitHub of the testing helpers answers with permissions, and refuses a token beyond them.
