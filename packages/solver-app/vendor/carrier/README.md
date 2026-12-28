# Vendored Taxi packages

The [solver adapter](../../src/ops/assetRfqTaxiAdapter.ts) uses `@arkade-taxi/client/fills` for
delivery and recovery. The database and wire modules import `@arkade-taxi/client/fills/storage`
so they can read existing records without loading the Node transport.

Root overrides point to these unpublished archives. A frozen install verifies each SHA-512
digest against `pnpm-lock.yaml`. The client, covenant and solver share `@arkade-os/sdk` 0.5.21
so the solver signs transactions with the same SDK instance that parsed them.

| Archive                                   | Source                                                           | sha256                                                             | sha512 (lockfile `integrity`)                                                                     |
| ----------------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| `arkade-taxi-client-0.0.0-f0480be8.tgz`   | ArkLabsHQ/arkade-taxi `f0480be810a9155dee08dcd96a959f54156bed87` | `5d0486ea4d7d9e3a81e5c4f2fcc5200bc432385162d7e75781cc1ee5f70acfa7` | `sha512-gVCIKvWo+Eg/dnEvCVDs2VJilhk7q3qqnMFlBd6nDu1/PoWjq4KL7dW9EdyQt1QftTsA8kRtqpAu9r0NaKJOjg==` |
| `arkade-taxi-covenant-0.0.0-f0480be8.tgz` | ArkLabsHQ/arkade-taxi `f0480be810a9155dee08dcd96a959f54156bed87` | `852a4a0366421c48d0d463ea2e2ecceccc83d6216dc3b7da2d0c7721b768fc30` | `sha512-JrJJRjSMVz/9Iji6IJU/TmxWu/xW4nnQm3igovnMGWsGzFn7q/JuA7Bfk7H7QgqYuSjwrowXg8/bv3QmjYsgJw==` |
| `arkade-taxi-protocol-0.0.0-f0480be8.tgz` | ArkLabsHQ/arkade-taxi `f0480be810a9155dee08dcd96a959f54156bed87` | `66fb4b5c0e56a76471740d03a1de9029150663321c9293d9720a6ad0506eb341` | `sha512-xVUK6x0LHyYnU3ftmCwR2adIyMvMUmOzi8db4vY/GVdunenooYIo1Rdf5+tsmoxHMNW3wT6/a8rLK0QLFurQEw==` |

All three packages come from the [Taxi #80](https://github.com/ArkLabsHQ/arkade-taxi/pull/80) squash merge at
commit `f0480be810a9155dee08dcd96a959f54156bed87`. The wallet (arkade-os/wallet#1058) checks these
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
ref=f0480be810a9155dee08dcd96a959f54156bed87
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
