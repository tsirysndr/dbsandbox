# Nix

The root flake builds dbsandbox from source for Linux x86_64/ARM64 and macOS
ARM64. The default package and development shell include unkernel. The flake
pins the upstream CLI source and the matching ZFS-enabled kernel from
unkernel-assets. Nix supplies Bun to run the CLI. Alpine downloads on first
use and stays in the user's unkernel cache.

Use `nix develop .#libkrun` or install the `#libkrun` package for the
additional bsdkrun and Docker tools. The macOS libkrun variant uses the
Homebrew libkrun setup documented in the root README.

After changing `bun.lock`, regenerate its integrity-pinned Nix fetchers:

```sh
bun scripts/generate-bun-nix.mjs
bun scripts/generate-bun-nix.mjs --check
```

PureScript registry sources are fetched using `spago.lock` integrity hashes.
When its bsdkrun SDK revision changes, update the archive hash in
`nix/purescript-deps.nix`. `nix flake update` updates the flake inputs.

Pushes build all three platforms. Version tags publish to FlakeHub and Flakestry
through FluentCI modules using GitHub OIDC. Both publishing workflows also accept
an existing version tag through their manual trigger.
