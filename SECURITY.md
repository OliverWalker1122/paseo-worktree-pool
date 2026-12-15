# Security policy

Security fixes target the latest version on `main`.

## Private reporting

Please report vulnerabilities through [GitHub private vulnerability reporting](https://github.com/OliverWalker1122/paseo-worktree-pool/security/advisories/new). If this channel is unavailable, ask the maintainer for a private contact without disclosing the issue publicly.

Include the plugin revision, Paseo and Git versions, daemon OS, preconditions, impact and steps to reproduce with a disposable repository. Remove credentials, private paths, workspace identifiers, process arguments and personal information. Please allow time for a coordinated fix before disclosure.

## Scope

Particularly relevant issues include deleting data outside an eligible cache, following links across repository boundaries, assigning an occupied checkout, losing pending changes or exposing sensitive data in notifications and tool results.

Paseo plugins run with host access. Review code before enabling a plugin. The planning prompt cannot enforce read-only access. Use trusted projects and providers, and keep backups before destructive operations.
