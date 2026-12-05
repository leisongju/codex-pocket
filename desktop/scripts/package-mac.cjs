const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { parseArgs } = require('node:util')

async function main() {
  const { packager } = await import('@electron/packager')
  const { values } = parseArgs({ options: { 'electron-zip-dir': { type: 'string' }, out: { type: 'string', default: 'release' } } })
  const packages = await packager({
    dir: '.',
    name: 'Codex Pocket',
    platform: 'darwin',
    out: values.out,
    overwrite: true,
    asar: { unpack: '**/electron/voice-helper' },
    extendInfo: 'electron/mac-voice-info.plist',
    icon: 'electron/icon.icns',
    appBundleId: 'ai.codexpocket.desktop',
    appCategoryType: 'public.app-category.developer-tools',
    ignore: [/^\/(src|release|scripts|vite\.config\.ts|tsconfig\.json|README\.md)(\/|$)/, /\.test\.cjs$/],
    electronZipDir: values['electron-zip-dir'],
  })
  if (!packages.length) throw new Error('macOS packaging did not produce an application.')
  for (const directory of packages) {
    const application = path.join(directory, 'Codex Pocket.app')
    execFileSync('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', '--timestamp=none', application], { stdio: 'inherit' })
    execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', application], { stdio: 'inherit' })
    console.log(application)
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
