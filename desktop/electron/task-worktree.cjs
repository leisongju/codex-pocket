const { execFile } = require('node:child_process')
const fs = require('node:fs/promises')
const path = require('node:path')
const { promisify } = require('node:util')
const { runSshScript } = require('../runtime/codex-transport.cjs')

const exec = promisify(execFile)

const remoteCheckout = `
set -eu
cd -- "$1"
common=$(git rev-parse --path-format=absolute --git-common-dir)
prefix=$(git rev-parse --show-prefix)
base=\${XDG_STATE_HOME:-"$HOME/.local/state"}/codex-pocket/worktrees
target="$base/$2"
branch="pocket/task-$2"
mkdir -p -- "$base"
if [ -e "$target" ]; then
  test "$(git -C "$target" rev-parse --path-format=absolute --git-common-dir)" = "$common"
  test "$(git -C "$target" branch --show-current)" = "$branch"
else
  if git show-ref --verify --quiet "refs/heads/$branch"; then
    git worktree add --quiet "$target" "$branch"
  else
    git worktree add --quiet -b "$branch" "$target" HEAD
  fi
fi
preferred="$target/\${prefix%/}"
if [ -d "$preferred" ]; then printf '%s\\n' "$preferred"; else printf '%s\\n' "$target"; fi
`

function createTaskWorktree(root) {
  return async function prepare({ host, directory, id, signal }) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id)) throw new Error('任务标识无效。')
    try {
      if (host.alias) return (await runSshScript(host.alias, remoteCheckout, [directory, id], { signal, timeout: 90_000 })).trim()
      const git = async (cwd, ...args) => (await exec('git', args, { cwd, signal, timeout: 90_000, windowsHide: true })).stdout.trim()
      const common = await git(directory, 'rev-parse', '--path-format=absolute', '--git-common-dir')
      const prefix = await git(directory, 'rev-parse', '--show-prefix')
      const target = path.join(root, id)
      const branch = 'pocket/task-' + id
      await fs.mkdir(root, { mode: 0o700, recursive: true })
      if (await fs.stat(target).catch((error) => { if (error.code !== 'ENOENT') throw error })) {
        if (await git(target, 'rev-parse', '--path-format=absolute', '--git-common-dir') !== common ||
            await git(target, 'branch', '--show-current') !== branch) throw new Error('此任务的工作目录已被其他分支占用。')
      } else {
        const existing = await git(directory, 'branch', '--list', branch)
        const args = existing ? [target, branch] : ['-b', branch, target, 'HEAD']
        await git(directory, 'worktree', 'add', '--quiet', ...args)
      }
      const preferred = path.resolve(target, prefix)
      return (await fs.stat(preferred).catch(() => null))?.isDirectory() ? preferred : target
    } catch (error) {
      if (signal?.aborted) throw error
      throw new Error('无法准备独立 Git 工作目录。' + (error.stderr?.trim() || error.message))
    }
  }
}

module.exports = { createTaskWorktree }
