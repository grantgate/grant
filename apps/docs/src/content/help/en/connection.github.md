---

title: GitHub connection
summary: Uses a GitHub App you created in GitHub. Grant starts workflows with it and reads how they end.
related: [connections, action.executor]
---

Create a GitHub App first. Then fill in its **Client ID** and **Private key** (the whole `.pem` file).

The App needs the repository permission **Actions: Read and write**, and has to be installed on the repositories whose workflows Grant runs. When you add a permission later, an owner of each account it is installed on has to approve.

Leave **API URL** and **Web URL** empty for github.com. Fill them in for GitHub Enterprise Server. One on a private network also has to be allowed with `GRANT_EGRESS_ALLOW_PRIVATE` on the Grant server.

**Webhook secret** is not needed: Grant receives no webhooks from GitHub. It asks GitHub for a run's status.

**Test the connection** signs in as the App and says where it is installed and whether it may run workflows.

**Example:** an App installed on `acme/web`, then an action that runs `deploy.yml` of `acme/web` through this connection.
