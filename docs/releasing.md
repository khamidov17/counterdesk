# GitHub releases

Counterdesk ships the operator console and the standalone MCP server from this repository. Console tags use `console-vX.Y.Z`. The MCP server uses `vX.Y.Z` and ships a built executable in a tarball. The version numbers advance independently.

## Install the standalone server

Download the tarball and its `SHA256SUMS` file from the [MCP 0.1.2 release](https://github.com/khamidov17/counterdesk/releases/tag/v0.1.2). The [client guide](../packages/mcp/README.md) includes the checksum command, offline installation and the MCP host configuration. To run the console, use its tagged source and `npm start`.

## Cut an MCP release

1. Update the version in `packages/mcp/package.json`, its lockfile, changelog, and versioned client links. Merge the changes to the default branch.
2. Tag that commit with the matching package version and push the tag.
3. In GitHub Actions, select **Release MCP on GitHub**, choose the version tag, and run the workflow. From a checkout, the equivalent command is `gh workflow run mcp-release.yml --ref vX.Y.Z`.
4. The workflow checks the tag, runs the tests, packs the CLI and installs that archive offline in an empty directory. The official MCP client starts the installed executable, checks its reported version and four tool schemas, calls the helpdesk fixture, and verifies a rejected refund.
5. A successful run creates a GitHub release with the tested archive and its SHA-256 checksum. A published version keeps its original assets. Use a new patch version for packaging corrections.

## Rehearse from a checkout

```sh
npm ci --prefix packages/mcp
out=$(mktemp -d)
(cd packages/mcp && npm pack --pack-destination "$out")
bash scripts/verify-mcp-archive.sh "$out"/*.tgz
```

The verified client needs Node.js 24 or later and the built archive. The release workflow uses GitHub's repository token. The [console release](https://github.com/khamidov17/counterdesk/releases/tag/console-v0.2.0) carries the refund benchmark report separately.
