# Vendored Taxi packages

The root `package.json` overrides resolve these names to the archives here until the Taxi publishes
them. A frozen install refuses any archive whose bytes differ from the `integrity` in
`pnpm-lock.yaml`, which is the sha512 below. Each pins `@arkade-os/sdk` 0.5.21 exactly, the npm
release the workspace pins, so one SDK copy is linked. The client parses each fill graph with its
own SDK and signs it through the solver's identity, so a second copy would hand one copy's
`Transaction` to the other's signer.

| Archive                                   | Source                                                           | sha256                                                             | sha512 (lockfile `integrity`)                                                                     |
| ----------------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| `arkade-taxi-client-2.0.0-334ac8f2.tgz`   | ArkLabsHQ/arkade-taxi `334ac8f2ec698f46fe6c9b60b40c23cf15c63c7d` | `21782cf6ef2ff839e3e0d95849892c6216b973604c67c8e0b7fb824d96a6862d` | `sha512-TVyVZK0CfX5yeIyeR7F4mqAq2tkNQSFTADksnfydjG9Mc7qjNgnxQnpyQ1+IQUC5KSPtBekWVAbI57/l5/uh/Q==` |
| `arkade-taxi-covenant-2.0.0-334ac8f2.tgz` | ArkLabsHQ/arkade-taxi `334ac8f2ec698f46fe6c9b60b40c23cf15c63c7d` | `437eed14e376a47106b41f12c4f687ba86d86a15059e959b9d62c4f0d962b748` | `sha512-aD2txKWhzjojoFcEF1rZ2AKtrzKWRBBq5aj1QgfNxP6B9DlgoDm8B/bT+CDCLnozYoY3MGjFOueqGQ6RIwDiCg==` |
| `arkade-taxi-protocol-2.0.0-334ac8f2.tgz` | ArkLabsHQ/arkade-taxi `334ac8f2ec698f46fe6c9b60b40c23cf15c63c7d` | `48127e997af1fad1156c268f943b05e199bd1af922c473def57a06bb2cd6b2a6` | `sha512-KfB4emEXHogGnzsr77OizxnpjfZ92+QsbDNACnf0oRWiDUGvZT4Q0a/ByXx960sigPcPUyeEsEvAobrEHAcFsQ==` |

The Taxi commit is the head of ArkLabsHQ/arkade-taxi#56 (`feat/native-signer`), which cuts 2.0.0 on
arkd's native signer. These archives are provisional: once #56 merges they are rebuilt from its
merge commit and swapped in, with the file names, the overrides and this table following. The Taxi
repository has no tags.

Check an archive:

```sh
sha256sum packages/solver-app/vendor/carrier/*.tgz
for f in packages/solver-app/vendor/carrier/*.tgz; do echo "$f sha512-$(openssl dgst -sha512 -binary "$f" | openssl base64 -A)"; done   # compare with pnpm-lock.yaml
```

Rebuild them from the Taxi commit:

```sh
git checkout 334ac8f2ec698f46fe6c9b60b40c23cf15c63c7d
rm -rf packages/*/dist   # the library builds do not clean, so an older dist would be packed
pnpm install --frozen-lockfile && pnpm -r build
OUT=$(mktemp -d)   # absolute: each pack runs from inside its own package
for p in client covenant protocol; do (cd packages/$p && pnpm pack --pack-destination "$OUT"); done
# then add the -334ac8f2 suffix to each file name in $OUT, compare sha256 with the table,
# and copy them into packages/solver-app/vendor/carrier/ of the solver checkout
```

`pnpm pack` has written the client's two `@arkade-taxi` dependencies in either order from run to
run, so repack the client until it matches; both orders name the same versions.
