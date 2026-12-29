# Vendored Taxi packages

The [solver adapter](../../src/ops/assetRfqTaxiAdapter.ts) uses `@arkade-taxi/client/fills` for
delivery and recovery. The database and wire modules import `@arkade-taxi/client/fills/storage`
so they can read existing records without loading the Node transport.

Root overrides point to these unpublished archives. A frozen install verifies each SHA-512
digest against `pnpm-lock.yaml`. The client, covenant and solver share `@arkade-os/sdk` 0.5.21
so the solver signs transactions with the same SDK instance that parsed them.

| Archive                                   | Source                                                           | sha256                                                             | sha512 (lockfile `integrity`)                                                                     |
| ----------------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| `arkade-taxi-client-0.0.0-9eb99805.tgz`   | ArkLabsHQ/arkade-taxi `9eb998053d49ab2c5eb8feabdac9e66d32d77422` | `d4ccb7c5ad99cf13829694dc5c132f9ceaf71663e2941eed4442816037db64b0` | `sha512-xj4M0IbcOcALGQ/FHidZvvujpfBfesu5fAFPDnAdCwrf2CfkkaXSIGMJkxKvcifqr8/yyg2hPUfOjXsBP62DsQ==` |
| `arkade-taxi-covenant-0.0.0-9eb99805.tgz` | ArkLabsHQ/arkade-taxi `9eb998053d49ab2c5eb8feabdac9e66d32d77422` | `852a4a0366421c48d0d463ea2e2ecceccc83d6216dc3b7da2d0c7721b768fc30` | `sha512-JrJJRjSMVz/9Iji6IJU/TmxWu/xW4nnQm3igovnMGWsGzFn7q/JuA7Bfk7H7QgqYuSjwrowXg8/bv3QmjYsgJw==` |
| `arkade-taxi-protocol-0.0.0-9eb99805.tgz` | ArkLabsHQ/arkade-taxi `9eb998053d49ab2c5eb8feabdac9e66d32d77422` | `66fb4b5c0e56a76471740d03a1de9029150663321c9293d9720a6ad0506eb341` | `sha512-xVUK6x0LHyYnU3ftmCwR2adIyMvMUmOzi8db4vY/GVdunenooYIo1Rdf5+tsmoxHMNW3wT6/a8rLK0QLFurQEw==` |

All three packages come from the [Taxi #88](https://github.com/ArkLabsHQ/arkade-taxi/pull/88) squash merge at
commit `9eb998053d49ab2c5eb8feabdac9e66d32d77422`. The wallet (arkade-os/wallet#1058) checks these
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
ref=9eb998053d49ab2c5eb8feabdac9e66d32d77422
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

`pnpm pack` can reorder the client's two `@arkade-taxi` dependencies. The build can also
reverse the first two imports in `dist/fills/index.js`. If a digest differs, compare the unpacked
files against the pinned archive. Rebuild and pack again to reproduce the pinned bytes.
