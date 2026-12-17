# Vendored Taxi packages

The root `package.json` overrides resolve these names to the archives here until the Taxi publishes
them. A frozen install refuses any archive whose bytes differ from the `integrity` in
`pnpm-lock.yaml`, which is the sha512 below. The client and covenant pin `@arkade-os/sdk` 0.5.21
exactly, the npm release the workspace pins, so one SDK copy is linked; the protocol has no
dependencies. The client parses each fill graph with its
own SDK and signs it through the solver's identity, so a second copy would hand one copy's
`Transaction` to the other's signer.

| Archive                                   | Source                                                           | sha256                                                             | sha512 (lockfile `integrity`)                                                                     |
| ----------------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| `arkade-taxi-client-0.0.0-bd681ab7.tgz`   | ArkLabsHQ/arkade-taxi `bd681ab7d954620afbefa412edf0720f36ce1fa6` | `9e260687d690fc793dc6e4aba56dd30669acdc0a5e0a13abd3f319fac71a04d8` | `sha512-TXkHO9cO4rXMpB5HlF1GcajfU2jNtLXBnFZ+p6ZnEPXYIGwO1hd8PfW4z5jyipvV8RO7N894INGy5hOXKYH0dw==` |
| `arkade-taxi-covenant-0.0.0-bd681ab7.tgz` | ArkLabsHQ/arkade-taxi `bd681ab7d954620afbefa412edf0720f36ce1fa6` | `852a4a0366421c48d0d463ea2e2ecceccc83d6216dc3b7da2d0c7721b768fc30` | `sha512-JrJJRjSMVz/9Iji6IJU/TmxWu/xW4nnQm3igovnMGWsGzFn7q/JuA7Bfk7H7QgqYuSjwrowXg8/bv3QmjYsgJw==` |
| `arkade-taxi-protocol-0.0.0-bd681ab7.tgz` | ArkLabsHQ/arkade-taxi `bd681ab7d954620afbefa412edf0720f36ce1fa6` | `e7b34ca70508141c59ca62273815414424ae8dfe6ab6a5c260ba3b3ebc416116` | `sha512-Q2ay0eqpcSjF8da/YF29fTv2VESOU/tGnvj8k1tOf5OrW8U4+p38JRProYVNFIfeOWlTqJGlReqLufzWXV/9Tw==` |

The Taxi commit is ArkLabsHQ/arkade-taxi main at #73. It includes #64, which makes a covenant
reclaim one Taxi-signed submission and so changes the covenant script. The Taxi has cut no release, so the packages are 0.0.0 and each file name
carries the commit. The wallet (arkade-os/wallet#1058) vendors the same bytes, and its native lane
fails when the two differ, so re-vendor both together.

Check an archive:

```sh
sha256sum packages/solver-app/vendor/carrier/*.tgz
for f in packages/solver-app/vendor/carrier/*.tgz; do echo "$f sha512-$(openssl dgst -sha512 -binary "$f" | openssl base64 -A)"; done   # compare with pnpm-lock.yaml
```

Rebuild them from the Taxi commit, on Linux, since gzip records the OS in each archive's header:

```sh
# in an arkade-taxi checkout
mkdir out && git archive --format=tar bd681ab7d954620afbefa412edf0720f36ce1fa6 |
  docker run --rm -i -v "$PWD/out:/out" node:24.22.2-bookworm bash -euo pipefail -c '
    mkdir /src && cd /src && tar -x && corepack enable
    pnpm install --frozen-lockfile && pnpm -r --filter "@arkade-taxi/client..." build
    for p in client covenant protocol; do (cd packages/$p && pnpm pack --pack-destination /out); done'
# then add the -bd681ab7 suffix to each file name in out/, compare sha256 with the table,
# and copy them into packages/solver-app/vendor/carrier/ of the solver checkout
```

`pnpm pack` has written the client's two `@arkade-taxi` dependencies in either order from run to
run, so repack the client until it matches; both orders name the same versions.
