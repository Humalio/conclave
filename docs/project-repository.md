# Keep a project repository on the hub

Use **Project Management → Project repository** to keep a shared Git branch and a private copy of your unfinished edits on the hub. Once a sync is confirmed, another authorized PC can start from that copy while the first PC is offline. The hub stores the source and Git history of the branches you attach. Repository access is opt-in per project.

## Set up the first PC

1. On the connector PC, approve the actual Git working folder for repository sync with this hub and one project on it, named by the project id that the console's project repository sheet shows. For a new destination, run `conclave destinations add <folder> --repository-sync --repository-project <project-id> --hub <hub>`. For an existing destination, use `conclave destinations access <destination-id> --repository-sync --repository-project <project-id> --hub <hub>`, or fill in the project id on the connector's local screen. The hub offers the folder to that project only, and the connector syncs it to no other. On a PC with a linked owner, only that owner can attach the folder; on a PC without one, only an admin. Approving the folder for another project is a new approval, and an attachment made under the old one stops. An approval made by a connector before approvals named a project names none: nothing syncs until the PC user approves the folder again with a project.
2. In the console, enable the project repository. Choose which eligible project members can participate. Repository access permits reading shared commits and publishing fast-forward updates from a linked folder. Treat committed files and their history as shared, including files that were later removed.
3. Choose **Work locally**, select the PC and approved folder, and enter the checked-out branch. Use a separate attachment for each working folder. The connector keeps existing Git remotes, including `origin`.
4. To include a new untracked file in your private draft, select it on that PC with `conclave destinations include <destination-id> <relative-file> --hub <hub>`. You can also include or exclude individual files in the local connector screen. Check the status in the console after the connector checks in.

## Continue on another PC

Approve an empty folder on the new PC, open the same project repository in the console, and link that folder to the same branch. Choose the private draft restore option to recover your staged and unstaged edits and selected untracked files. A clean branch checkout is sufficient to collaborate on shared commits. Credentials, dependencies, other worktrees, ignored files and unselected untracked files stay on the original PC. Install the project’s local tools on the new PC as usual.

A PC can commit while disconnected. After reconnection the connector publishes a fast-forward or advances a clean local checkout. When the histories diverge, reconcile the commits in Git on the PC. A dirty checkout with incoming changes waits. Before shutting down, check the last confirmed sync and review what stayed local. Pausing sync retains the hub copy. Removing a folder attachment stops sync for that folder. Your private draft on the hub lives as long as one of your folders syncs that branch: link the new PC before you disconnect the old one. Disconnecting your last folder on the branch, or losing repository access, deletes your private draft from the hub. Shared commits stay.

## Operations

The hub validates bundles with Git. The supplied hub image includes Git. For a direct Node installation, install Git on the hub and make it available to the hub service. Include the hub SQLite database and its usual coordinated backup in recovery. Restore into an isolated hub and check a shared commit and an owner’s private draft before reconnecting PCs.

Each transfer carries a complete Git bundle of up to 32 MiB. The hub allows up to 512 MiB of repository storage per project. Check the last confirmed sync before relying on the hub copy, especially for repositories with large files in their history. A history or draft over the limit shows **Too large to sync**: the connector measures it before packing, and tries again only when the commit or the draft changes.

The audit log records each attachment, upload of shared commits, draft restore request and disconnection, by ids only. Each record names the folder's owner with their role at the time: an admin as the admin, a member as a member. Records written before this change name every owner as the admin, whatever their role; they are kept as written.

Repository sync covers individual Git branches. Submodule worktrees, Git LFS objects stored outside Git, running sessions and machine configuration require their usual setup. Use [team checkout](checkout.md) for a coordinated transfer of agents and their handouts.

