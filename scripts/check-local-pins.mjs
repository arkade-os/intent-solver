/** Refuses a publish while any dependency or override still points at a local path. */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const LOCAL = /^(file|link):/

export const localPins = (root) => {
  const manifests = [
    'package.json',
    ...readdirSync(join(root, 'packages'))
      .map((name) => join('packages', name, 'package.json'))
      .filter((path) => existsSync(join(root, path))),
  ]
  const found = manifests.flatMap((path) => {
    const manifest = JSON.parse(readFileSync(join(root, path), 'utf8'))
    const pins = {
      ...manifest.dependencies,
      ...manifest.optionalDependencies,
      ...manifest.peerDependencies,
      ...manifest.pnpm?.overrides,
    }
    return Object.entries(pins)
      .filter(([, pin]) => LOCAL.test(pin))
      .map(([name, pin]) => `${path}: ${name} -> ${pin}`)
  })
  // Overrides can live here too. Matched as text so the release needs no YAML parser.
  const workspace = readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf8')
  for (const line of workspace.split('\n')) {
    if (/^[^#]*:\s*['"]?(file|link):/.test(line)) found.push(`pnpm-workspace.yaml: ${line.trim()}`)
  }
  return found
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const found = localPins(process.cwd())
  if (found.length > 0) {
    console.error(
      `Replace local dependency pins with published versions before publishing packages:\n${found.join('\n')}`,
    )
    process.exit(1)
  }
}
