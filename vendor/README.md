# Vendored packages

This draft uses the SDK and swap packages from the same source commit of
[ts-sdk](https://github.com/arkade-os/ts-sdk/tree/7aee9e04ed7bf8b28401cd4efb4b45da04489394).
The root overrides keep every package and the swap client on that SDK build.

| Archive                               | Commit                                     | Package                  | SHA-256                                                            |
| ------------------------------------- | ------------------------------------------ | ------------------------ | ------------------------------------------------------------------ |
| `arkade-os-sdk-unified-7aee9e04.tgz`  | `7aee9e04ed7bf8b28401cd4efb4b45da04489394` | `@arkade-os/sdk` 0.5.17  | `9bae9d9d632846deff312df1d00d2eb38a511b4480473669de77c02f5f3b3443` |
| `arkade-os-swap-unified-7aee9e04.tgz` | `7aee9e04ed7bf8b28401cd4efb4b45da04489394` | `@arkade-os/swap` 0.1.19 | `45687d5427447c510dffa22ea4ded5c5c0b3cac08833c8ba5f072ee55dd89f9c` |

To reproduce these inputs, build the ts-sdk stack and run `npm pack --ignore-scripts`
in `packages/sdk` and `corepack pnpm pack` in `packages/swap`. The latter resolves
the swap manifest's `workspace:*` dependency to the SDK version.

This SDK and swap pair includes the nonce-v2 client support used by the #432
solver draft.

When the packages are published from the integrated SDK stack, move the direct
pins and lockfile together with removal of the overrides, `COPY vendor` in the
Dockerfile, and the vendor packaging test.
