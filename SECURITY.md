# Security policy

## Supported versions

Security fixes go into the latest release on npm. Before 1.0 there are no maintenance branches, so a fix comes out as
a patch of the latest minor version.

## Reporting a vulnerability

Report it privately through
[GitHub's private vulnerability reporting](https://github.com/Huldoser/code-inventory-mcp/security/advisories/new), not
in a public issue. Say which version is affected and how to reproduce it; a small project that triggers it helps most.

`code-inventory-mcp` exposes read-only MCP tools over stdio and never executes code from the analyzed project. Only the
`change_impact` tool invokes `git` to read the requested diff. A scanned project that makes the server run project code
or another command, write or modify files, or reach the network is a vulnerability, and so is a problem in a dependency
that the server exposes.

You get a first reply within 14 days. Once the problem is confirmed, the fix is released as soon as it is ready, with a
GitHub security advisory that credits you unless you prefer not to be named.
