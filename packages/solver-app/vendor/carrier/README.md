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
| `arkade-taxi-client-0.0.0-def9ce44.tgz`   | ArkLabsHQ/arkade-taxi `def9ce4487b5e30d6a4c524e0b43eeb0a979a352` | `c9bc27fab69d0a00053310a063b51adf0c9583b96dbaea6ae52f69cafc91b762` | `sha512-EwJxV5j5Jn5K03tscaV6clMRjMdG3Xh+BnhqkAgo8nyM+QerES10RI46k1OS1BW405qdQFA/TezPFiInHq14Jw==` |
| `arkade-taxi-covenant-0.0.0-1476025c.tgz` | ArkLabsHQ/arkade-taxi `1476025ce9ef907d156da494159548ef86fe11f5` | `852a4a0366421c48d0d463ea2e2ecceccc83d6216dc3b7da2d0c7721b768fc30` | `sha512-JrJJRjSMVz/9Iji6IJU/TmxWu/xW4nnQm3igovnMGWsGzFn7q/JuA7Bfk7H7QgqYuSjwrowXg8/bv3QmjYsgJw==` |
| `arkade-taxi-protocol-0.0.0-1476025c.tgz` | ArkLabsHQ/arkade-taxi `1476025ce9ef907d156da494159548ef86fe11f5` | `66fb4b5c0e56a76471740d03a1de9029150663321c9293d9720a6ad0506eb341` | `sha512-xVUK6x0LHyYnU3ftmCwR2adIyMvMUmOzi8db4vY/GVdunenooYIo1Rdf5+tsmoxHMNW3wT6/a8rLK0QLFurQEw==` |

The client adds wallet helpers from [Taxi #75](https://github.com/ArkLabsHQ/arkade-taxi/pull/75).
Only `dist/wallet` differs from the #74 package. The solver uses the unchanged root entry point.
The covenant and protocol remain at #74. The wallet (arkade-os/wallet#1058) checks these three
archives against its own copies in its native tests.

Check an archive:

```sh
sha256sum packages/solver-app/vendor/carrier/*.tgz
for f in packages/solver-app/vendor/carrier/*.tgz; do echo "$f sha512-$(openssl dgst -sha512 -binary "$f" | openssl base64 -A)"; done   # compare with pnpm-lock.yaml
```

Rebuild on Linux with Bash. The gzip header records the operating system.

```sh
# in an arkade-taxi checkout
set -euo pipefail
mkdir out
for p in client covenant protocol; do
  ref=1476025ce9ef907d156da494159548ef86fe11f5
  if [ "$p" = client ]; then ref=def9ce4487b5e30d6a4c524e0b43eeb0a979a352; fi
  git archive --format=tar "$ref" |
  docker run --rm -i -e p="$p" -v "$PWD/out:/out" node:24.22.2-bookworm bash -euo pipefail -c '
    mkdir /src && cd /src && tar -x && corepack enable
    pnpm install --frozen-lockfile && pnpm -r --filter "@arkade-taxi/client..." build
    cd packages/$p && pnpm pack --pack-destination /out'
  mv "out/arkade-taxi-$p-0.0.0.tgz" "out/arkade-taxi-$p-0.0.0-${ref:0:8}.tgz"
done
# compare sha256 with the table,
# and copy them into packages/solver-app/vendor/carrier/ of the solver checkout
```

`pnpm pack` has written the client's two `@arkade-taxi` dependencies in either order from run to
run, so repack the client until it matches; both orders name the same versions.
