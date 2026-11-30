# Vendored packages

This draft uses the SDK from [ts-sdk #1300](https://github.com/arkade-os/ts-sdk/pull/1300)
and the swap package from [ts-sdk #1316](https://github.com/arkade-os/ts-sdk/pull/1316),
whose SDK tree is identical. The root overrides keep every package and the swap
client on this same SDK build.

| Archive | Commit | Package | SHA-256 |
| --- | --- | --- | --- |
| `arkade-os-sdk-pr1300-071af56f.tgz` | `071af56f6483edcdc2886097ba92594b8f1b8472` | `@arkade-os/sdk` 0.5.14 | `44974e972ad9c0818de01f6ef31d74b1eb5ff63f0f0a97fd75b194a5b3606453` |
| `arkade-os-swap-pr1316-69bada3f.tgz` | `69bada3f` | `@arkade-os/swap` 0.1.16 | `01952dd475ca886827c32df575eb73b3333b078eb3333f62a019a7996a60aeb7` |

To reproduce these inputs, build the ts-sdk stack and run `npm pack --ignore-scripts`
in `packages/sdk` and `corepack pnpm pack` in `packages/swap`. The latter resolves
the swap manifest's `workspace:*` dependency to the SDK version.

The #432 nonce-v2 draft uses a sibling `ts-sdk` head. If both drafts are tested
together, rebuild one SDK/swap pair from a combined source head and use those
two archives as the workspace overrides.

When the packages are published from the integrated SDK stack, move the direct
pins and lockfile together with removal of the overrides, `COPY vendor` in the
Dockerfile, and the vendor packaging test.
