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
| `arkade-taxi-client-0.0.0-1529c1ec.tgz`   | ArkLabsHQ/arkade-taxi `1529c1ec4379573c996f273cff8e1c938d5e1ec4` | `d6be49c2adffedbbf7813e00708f3d47b13eaa18f3025881735c07075c0a5d6a` | `sha512-WiI/oNFLfV8zUc2fpeYv1DMaVm8nmL+Vrw5cDD1b5XYlo9rQ25FtuF4AGN0qXXq3S44tVPvNz9zTLgDIqakPgQ==` |
| `arkade-taxi-covenant-0.0.0-1529c1ec.tgz` | ArkLabsHQ/arkade-taxi `1529c1ec4379573c996f273cff8e1c938d5e1ec4` | `852a4a0366421c48d0d463ea2e2ecceccc83d6216dc3b7da2d0c7721b768fc30` | `sha512-JrJJRjSMVz/9Iji6IJU/TmxWu/xW4nnQm3igovnMGWsGzFn7q/JuA7Bfk7H7QgqYuSjwrowXg8/bv3QmjYsgJw==` |
| `arkade-taxi-protocol-0.0.0-1529c1ec.tgz` | ArkLabsHQ/arkade-taxi `1529c1ec4379573c996f273cff8e1c938d5e1ec4` | `66fb4b5c0e56a76471740d03a1de9029150663321c9293d9720a6ad0506eb341` | `sha512-xVUK6x0LHyYnU3ftmCwR2adIyMvMUmOzi8db4vY/GVdunenooYIo1Rdf5+tsmoxHMNW3wT6/a8rLK0QLFurQEw==` |

All three packages come from the [Taxi #76](https://github.com/ArkLabsHQ/arkade-taxi/pull/76) squash merge at
commit `1529c1ec4379573c996f273cff8e1c938d5e1ec4`. The wallet (arkade-os/wallet#1058) checks these
three archives against its own copies in its native tests.

Check an archive:

```sh
sha256sum packages/solver-app/vendor/carrier/*.tgz
for f in packages/solver-app/vendor/carrier/*.tgz; do echo "$f sha512-$(openssl dgst -sha512 -binary "$f" | openssl base64 -A)"; done   # compare with pnpm-lock.yaml
```

Rebuild on Linux with Bash. The gzip header records the operating system.

```sh
# in an arkade-taxi checkout
set -euo pipefail
ref=1529c1ec4379573c996f273cff8e1c938d5e1ec4
mkdir out
git archive --format=tar "$ref" |
docker run --rm -i -v "$PWD/out:/out" node:24.22.2-bookworm bash -euo pipefail -c '
  mkdir /src && cd /src && tar -x && corepack enable
  pnpm install --frozen-lockfile && pnpm -r --filter "@arkade-taxi/client..." build
  for p in client covenant protocol; do
    cd /src/packages/$p && pnpm pack --pack-destination /out
  done'
for p in client covenant protocol; do
  mv "out/arkade-taxi-$p-0.0.0.tgz" "out/arkade-taxi-$p-0.0.0-${ref:0:8}.tgz"
done
# compare sha256 with the table,
# and copy them into packages/solver-app/vendor/carrier/ of the solver checkout
```

`pnpm pack` has written the client's two `@arkade-taxi` dependencies in either order from run to
run, so repack the client until it matches; both orders name the same versions.
