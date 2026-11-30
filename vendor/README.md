# Vendored packages

This draft uses the SDK and swap packages from the same source commit of
[ts-sdk](https://github.com/arkade-os/ts-sdk/tree/d8f201ba57bdcd6cbb16e17747614a297c800d06).
The root overrides keep every package and the swap client on that SDK build.

| Archive                               | Commit                                     | Package                  | SHA-256                                                            |
| ------------------------------------- | ------------------------------------------ | ------------------------ | ------------------------------------------------------------------ |
| `arkade-os-sdk-unified-d8f201ba.tgz`  | `d8f201ba57bdcd6cbb16e17747614a297c800d06` | `@arkade-os/sdk` 0.5.14  | `87a46c0c678d672ac506cf11855b6cf5e74b9992217475505670bf13f768ad00` |
| `arkade-os-swap-unified-d8f201ba.tgz` | `d8f201ba57bdcd6cbb16e17747614a297c800d06` | `@arkade-os/swap` 0.1.16 | `0e59645de95e9c25ad982bbd42daf084b99b5f904bafb6039d9892c7ffee6026` |

To reproduce these inputs, build the ts-sdk stack and run `npm pack --ignore-scripts`
in `packages/sdk` and `corepack pnpm pack` in `packages/swap`. The latter resolves
the swap manifest's `workspace:*` dependency to the SDK version.

This SDK and swap pair includes the nonce-v2 client support used by the #432
solver draft.

When the packages are published from the integrated SDK stack, move the direct
pins and lockfile together with removal of the overrides, `COPY vendor` in the
Dockerfile, and the vendor packaging test.
