# Release the MCP server

The independently packaged CLI lives in `packages/mcp`. Its package version, changelog and Git tag should match. From the repository root, run the tests and scenario suite in the README. Then inspect the package:

```sh
cd packages/mcp
npm pack --dry-run
npm pack
```

Install the resulting tarball in an empty directory to exercise the same binary a registry consumer will install. For the first public release, authenticate to the npm account that will own the package and publish from the package directory:

```sh
npm login
npm publish --access public
npm view counterdesk-mcp@0.1.1 version dist.integrity
```

For later versions, enable an npm trusted publisher for the GitHub repository and workflow file `npm-release.yml`. Bump the package version and update its changelog. Tag that commit with the matching `vX.Y.Z`, then dispatch **Publish MCP to npm** against that tag. The workflow checks the tag, runs verification, and publishes with provenance. npm release versions are immutable.

## Console releases

The console and refund worker share the private root package version. Console releases use tags such as `console-v0.2.0`. The [MCP 0.1.1 release](https://github.com/khamidov17/counterdesk/releases/tag/v0.1.1) has its own installable tarball.
