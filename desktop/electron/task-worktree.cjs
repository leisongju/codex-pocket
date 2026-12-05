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

const remoteManage = `
set -eu
cd -- "$1"
base=\${XDG_STATE_HOME:-"$HOME/.local/state"}/codex-pocket/worktrees
target="$base/$2"
branch="pocket/task-$2"
if [ ! -d "$target" ]; then exit 0; fi
test "$(git -C "$target" rev-parse --path-format=absolute --git-common-dir)" = "$(git rev-parse --path-format=absolute --git-common-dir)"
test "$(git -C "$target" branch --show-current)" = "$branch"
if [ "$3" = "remove" ]; then git worktree remove "$target"; exit 0; fi
printf '%s\n' "$target" "$branch"
git -C "$target" status --porcelain
`

function createTaskWorktree(root) {
  const validId = (id) => /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id)
  async function prepare({ host, directory, id, signal }) {
    if (!validId(id)) throw new Error('任务标识无效。')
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
  prepare.manage = async ({ host, directory, id, remove }) => {
    if (!validId(id)) throw new Error('任务标识无效。')
    try {
      if (host.alias) {
        const result = await runSshScript(host.alias, remoteManage, [directory, id, remove ? 'remove' : 'inspect'], { timeout: 25_000 })
        if (remove || !result.trim()) return { exists: false }
        const [directory, branch, ...status] = result.trimEnd().split('\n')
        return { exists: true, directory, branch, dirty: status.some(Boolean) }
      }
      const target = path.join(root, id)
      const stat = await fs.lstat(target).catch((error) => { if (error.code !== 'ENOENT') throw error })
      if (!stat) return { exists: false }
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('独立目录已被移动或替换。')
      const git = async (cwd, ...args) => (await exec('git', args, { cwd, timeout: 25_000, windowsHide: true })).stdout.trim()
      const branch = 'pocket/task-' + id
      if (await git(target, 'rev-parse', '--path-format=absolute', '--git-common-dir') !== await git(directory, 'rev-parse', '--path-format=absolute', '--git-common-dir') ||
          await git(target, 'branch', '--show-current') !== branch) throw new Error('独立目录不属于此任务。')
      if (remove) { await git(directory, 'worktree', 'remove', target); return { exists: false } }
      return { exists: true, directory: target, branch, dirty: !!(await git(target, 'status', '--porcelain')) }
    } catch (error) {
      throw new Error(error.stderr?.trim() || error.message)
    }
  }
  return prepare
}

module.exports = { createTaskWorktree }
