const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const path = require('node:path')
const { parseArgs } = require('node:util')

async function main() {
  const { packager } = await import('@electron/packager')
  const { values } = parseArgs({
    options: { arch: { type: 'string', default: 'x64' }, 'electron-zip-dir': { type: 'string' } },
  })
  if (!['x64', 'arm64'].includes(values.arch)) throw new Error('Windows builds support x64 and arm64.')

  const temporary = await mkdtemp(path.join(tmpdir(), 'pocket-win-icon-'))
  try {
    const png = await readFile(path.join(__dirname, '../electron/windows-icon.png'))
    const icon = path.join(temporary, 'CodexPocket.ico')
    const header = Buffer.alloc(22)
    header.writeUInt16LE(1, 2)
    header.writeUInt16LE(1, 4)
    // The zero width and height bytes encode a 256 × 256 PNG icon.
    header.writeUInt16LE(1, 10)
    header.writeUInt16LE(32, 12)
    header.writeUInt32LE(png.length, 14)
    header.writeUInt32LE(header.length, 18)
    await writeFile(icon, Buffer.concat([header, png]))

    const packages = await packager({
      dir: path.resolve(__dirname, '..'),
      name: 'Codex Pocket',
      platform: 'win32',
      arch: values.arch,
      tmpdir: temporary,
      out: path.resolve(__dirname, '../release'),
      overwrite: true,
      asar: true,
      icon,
      ignore: [/^\/(src|release|scripts|vite\.config\.ts|tsconfig\.json|README\.md)(\/|$)/,
        /\.test\.cjs$/, /^\/electron\/(icon\.icns|voice-helper|mac-voice-info\.plist)$/],
      electronZipDir: values['electron-zip-dir'],
    })
    if (!packages.length) throw new Error('Windows packaging did not produce an application.')
    packages.forEach((directory) => console.log(directory))
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
