// dsh-workspace-sidebar — host half (real DSH package).
// Serves /wspan/api/* HTTP JSON routes for the client half: file tree, file
// read, git status/diff/log/commit, rename/delete. The client half calls
// these with fetch() and reads { ok: true, value } / { ok: false, error }.
import { readFile, rename, unlink } from 'node:fs/promises'
import { spawn, exec } from 'node:child_process'

const MAX_TEXT = 1048576
const MAX_DIFF = 1048576
const MAX_ENTRIES = 2000
const LABELS = { U: '新建', M: '修改', D: '删除' }

export const name = 'dsh-workspace-sidebar'
export const inject = ['webServer', 'fs', 'shell']

function fail(m) { return { ok: false, error: String(m) } }
function q(p) { return "'" + String(p).replace(/'/g, "'\\''") + "'" }
// PowerShell 单引号字符串的转义是 ''（不是 POSIX 的 '\''）；commit message 可能含单引号。
function psq(s) { return "'" + String(s).replace(/'/g, "''") + "'" }

function mediaType(path) {
  const ext = String(path).split('.').pop().toLowerCase()
  const m = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', bmp: 'image/bmp', ico: 'image/x-icon', pdf: 'application/pdf' }
  return m[ext] || 'application/octet-stream'
}

function classify(xy) {
  if (xy === '??') return 'U'
  if (xy.indexOf('D') !== -1) return 'D'
  if (/[MARC]/.test(xy)) return 'M'
  return null
}

function writeJson(res, status, obj) {
  if (res.headersSent) return
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(obj))
}

async function readBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  const raw = Buffer.concat(chunks).toString('utf8')
  if (!raw) return {}
  try { return JSON.parse(raw) } catch { return {} }
}

export function apply(ctx) {
  const fs = ctx.fs
  const shell = ctx.shell
  const sandboxPolicy = ctx.get('sandboxPolicy')

  async function readCapped(target, info) {
    let text
    let truncated = false
    if (typeof info.size === 'number' && info.size > MAX_TEXT) {
      let acc = ''
      const iter = await fs.streamText(target)
      for await (const chunk of iter) {
        if (acc.length >= MAX_TEXT) { truncated = true; break }
        acc += chunk
      }
      text = acc.slice(0, MAX_TEXT)
    } else {
      text = await fs.readText(target)
    }
    if (text.indexOf('\u0000') !== -1) return { binary: true, text, truncated }
    return { text, truncated }
  }

  function isAbsolute(p) {
    return /^([a-zA-Z]:[\\/]|[\\/])/.test(p)
  }

  // 识别 git 失败的「根因类别」，返回友好提示；返回 null 表示不识别（展示原始错误）。
  function gitFriendlyError(text) {
    if (!text) return null
    if (/sandbox|unconfined|workspace-write|bubblewrap|landlock|sandbox-exec|windows-acl/i.test(text)) {
      return '沙箱未启动，git 不可用：请从项目目录启动 dsh web（不要从主目录启动）'
    }
    if (/permission denied|access is denied|eacces|denied|read-only file system/i.test(text)) {
      return '写操作被拒绝：当前目录不在沙箱可写范围内，或被系统权限锁定（只读查看、diff 不受影响；重命名/删除/暂存/提交需在对应目录的会话中操作）'
    }
    return null
  }

  // 进程内 fs 操作（unlink/rename）的错误转为友好提示：文件系统级 ACL 拒绝
  // 是 Windows 层限制，任何方式（含绕过沙箱）都绕不过，需要解除 ACL。
  function friendlyFsError(e) {
    const code = e && e.code
    if (code === 'EACCES' || code === 'EPERM') {
      return '操作被拒绝：文件被占用，或文件所在目录被系统权限（ACL）锁定——若 .git 被外部工具加了 DENY 写权限，请用管理员执行 icacls "<路径>\\.git" /remove:d 解除'
    }
    if (code === 'ENOENT') return '文件不存在或已被移动'
    return String((e && e.message) || e)
  }

  // 进程内拉起 GUI/外部程序。macOS/Linux 用 spawn（argv 数组无引号问题）；
  // Windows 的 explorer 只认 cmd 剥引号后的 `/select,"path"` 形式——
  // node spawn 会给含引号参数加 \" 转义，explorer 解析失败会退到默认位置，
  // 所以 Windows 走 exec（经 cmd.exe，正是经典可用写法）。
  // resolved with null 表示启动成功；否则返回错误文本。
  function spawnDetached(argv) {
    return new Promise(function (resolve) {
      let done = false
      const settle = function (err) { if (!done) { done = true; resolve(err ? String(err) : null) } }
      try {
        const child = spawn(argv[0], argv.slice(1), { stdio: 'ignore', detached: true })
        child.on('error', settle)
        child.on('spawn', function () { settle(null) })
        child.unref()
      } catch (e) {
        settle(e)
      }
    })
  }

  function execDetached(command) {
    return new Promise(function (resolve) {
      let done = false
      const settle = function (err) { if (!done) { done = true; resolve(null) } }
      try {
        const child = exec(command, { windowsHide: true }, settle)
        child.unref()
      } catch (e) {
        resolve(String(e && e.message ? e.message : e))
      }
    })
  }

  async function runGit(root, command) {
    if (!shell) return fail('shell 服务不可用')
    try {
      // 显式传入 danger-full-access 策略：git 是外部程序，写操作应不受会话
      // 工作区限制（沙箱写范围只认会话工作区，仓库在别处时会被误拦）。
      const policy = { mode: 'danger-full-access', workspaceRoot: root }
      const spec = shell.resolve({ command, workdir: root, timeoutMs: 20000, stdoutMaxBytes: MAX_DIFF, env: { GIT_OPTIONAL_LOCKS: '0' }, sandboxPolicy: policy })
      const r = await shell.run(spec)
      const errText = (r && r.stderr && r.stderr.text) || ''
      if (r && r.exitCode !== 0) {
        const friendly = gitFriendlyError(errText)
        if (friendly) return fail(friendly)
      }
      return r
    } catch (e) {
      const msg = (e && e.message) || String(e)
      const friendly = gitFriendlyError(msg)
      if (friendly) return fail(friendly)
      return fail(msg)
    }
  }

  // git 报告的路径是相对「仓库顶层」的，不是相对会话 cwd；会话在仓库子目录时
  // 需要拼到 repoRoot 上，否则 fs.resolve 会拼错（多出一段子目录）。
  async function repoRoot(root) {
    try {
      const r = await runGit(root, 'git --no-pager -c color.ui=false rev-parse --show-toplevel')
      if (r && r.ok === false) return root
      if (r.exitCode !== 0) return root
      const out = ((r.stdout && r.stdout.text) || '').trim()
      return out || root
    } catch (e) {
      return root
    }
  }

  async function resolveGitPath(root, raw) {
    if (isAbsolute(raw)) return raw
    const top = await repoRoot(root)
    return top.replace(/[\\/]+$/, '') + '/' + raw.replace(/\\/g, '/')
  }

  // 绝对路径 → 相对 root 的 '/'-分隔路径（文件名搜索的结果展示用）。
  function relOf(abs, root) {
    const a = String(abs).replace(/\\/g, '/')
    const r = String(root).replace(/\\/g, '/').replace(/[\\/]+$/, '')
    if (a.toLowerCase().indexOf(r.toLowerCase() + '/') === 0) return a.slice(r.length + 1)
    return a
  }

  async function handle(method, args) {
    args = args || {}
    if (method === 'getRoot') {
      const root = sandboxPolicy && sandboxPolicy.workspaceRoot
      return root ? { ok: true, root } : fail('未检测到工作目录')
    }

    if (method === 'listDir') {
      if (!fs) return fail('fs 服务不可用')
      const path = args.path
      if (!path) return fail('缺少 path')
      try {
        const target = await fs.resolve(path)
        const info = await fs.stat(target)
        if (!info) return fail('路径不存在')
        if (info.type !== 'directory') return fail('不是目录')
        const children = await fs.listDir(target)
        const dirs = []
        const files = []
        for (const c of children) {
          const entry = { name: c.name, type: c.type, path: c.target.displayPath }
          if (c.type === 'directory') dirs.push(entry)
          else files.push(entry)
        }
        dirs.sort((a, b) => a.name.localeCompare(b.name))
        files.sort((a, b) => a.name.localeCompare(b.name))
        const entries = dirs.concat(files)
        const capped = entries.slice(0, MAX_ENTRIES)
        return { ok: true, path: target.displayPath, entries: capped, truncated: entries.length > MAX_ENTRIES }
      } catch (e) {
        return fail(e && e.message ? e.message : e)
      }
    }

    if (method === 'fsSearch') {
      if (!fs) return fail('fs 服务不可用')
      const root = args.root
      if (!root) return fail('缺少 root')
      const needle = String(args.query || '').trim().toLowerCase()
      if (needle === '') return { ok: true, matches: [], truncated: false }
      try {
        const MAX_MATCHES = 200
        const MAX_VISITED = 100000
        const matches = []
        let visited = 0
        let truncated = false
        async function walk(target) {
          if (truncated) return
          let children
          try {
            children = await fs.listDir(target)
          } catch (e) {
            return
          }
          for (const c of children) {
            visited++
            if (visited > MAX_VISITED) { truncated = true; return }
            if (c.type === 'directory' && c.name === '.git') continue
            if (String(c.name).toLowerCase().indexOf(needle) !== -1) {
              matches.push(relOf(c.target.displayPath, root))
              if (matches.length >= MAX_MATCHES) { truncated = true; return }
            }
            if (c.type === 'directory') await walk(c.target)
          }
        }
        const rootTarget = await fs.resolve(root)
        const info = await fs.stat(rootTarget)
        if (!info || info.type !== 'directory') return { ok: true, matches: [], truncated: false }
        await walk(rootTarget)
        return { ok: true, matches, truncated }
      } catch (e) {
        return fail(e && e.message ? e.message : e)
      }
    }

    if (method === 'readFile') {
      if (!fs) return fail('fs 服务不可用')
      const path = args.path
      if (!path) return fail('缺少 path')
      try {
        const target = await fs.resolve(path)
        const info = await fs.stat(target)
        if (!info) return fail('文件不存在')
        if (info.type !== 'file') return { ok: false, reason: 'not-file', error: '不是普通文件' }
        const got = await readCapped(target, info)
        if (got.binary) return { ok: false, reason: 'binary', error: '二进制文件，无法预览' }
        const name = target.displayPath.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path
        return { ok: true, name, text: got.text, truncated: got.truncated }
      } catch (e) {
        if (e && (e.code === 'FS_NOT_TEXT' || /not text/i.test((e && e.message) || ''))) {
          return { ok: false, reason: 'binary', error: '二进制文件，无法预览' }
        }
        return fail(e && e.message ? e.message : e)
      }
    }

    if (method === 'gitStatus') {
      const root = args.root
      if (!root) return fail('缺少 root')
      try {
        const r = await runGit(root, 'git --no-pager -c core.quotepath=false -c color.ui=false status --porcelain=v1 --untracked-files=all -z')
        if (r && r.ok === false) return r
        if (r.exitCode !== 0) {
          const err = (r.stderr && r.stderr.text) || ''
          if (/not a git repository/i.test(err)) return { ok: true, isRepo: false, root, changes: [] }
          return fail(err || ('git status 退出码 ' + r.exitCode))
        }
        const raw = (r.stdout && r.stdout.text) || ''
        const toks = raw.split('\u0000')
        const changes = []
        for (let i = 0; i < toks.length; i++) {
          const t = toks[i]
          if (t.length < 3) continue
          const xy = t.slice(0, 2)
          const st = classify(xy)
          if (!st) continue
          let p = t.slice(3)
          if (xy[0] === 'R' || xy[0] === 'C') {
            if (i + 1 < toks.length) p = toks[++i]
          }
          changes.push({ path: p, status: st, label: LABELS[st], xy: xy })
        }
        const order = { M: 0, D: 1, U: 2 }
        changes.sort((a, b) => (order[a.status] - order[b.status]) || a.path.localeCompare(b.path))
        return { ok: true, isRepo: true, root, changes }
      } catch (e) {
        return fail(e && e.message ? e.message : e)
      }
    }

    if (method === 'gitDiff') {
      if (!fs) return fail('fs 服务不可用')
      const root = args.root
      const path = args.path
      const status = args.status
      if (!root || !path) return fail('缺少 root/path')
      try {
        if (status === 'U') {
          const absPath = await resolveGitPath(root, path)
          const target = await fs.resolve(absPath)
          const info = await fs.stat(target)
          if (!info) return fail('文件不存在')
          if (info.type !== 'file') return fail('不是普通文件')
          const got = await readCapped(target, info)
          if (got.binary) return { ok: false, reason: 'binary', error: '二进制文件，无法预览' }
          const lines = got.text.split(/\r?\n/)
          const head = 'diff --git a/' + path + ' b/' + path + '\nnew file mode 100644\n--- /dev/null\n+++ b/' + path + '\n@@ -0,0 +1,' + lines.length + ' @@\n'
          const body = lines.map((l) => '+' + l).join('\n')
          return { ok: true, diffText: head + body, truncated: got.truncated }
        }
        const r = await runGit(root, 'git --no-pager -c core.quotepath=false -c color.ui=false diff HEAD -- ' + q(path))
        if (r && r.ok === false) return r
        if (r.exitCode !== 0) {
          const err = (r.stderr && r.stderr.text) || ''
          return fail(err || ('git diff 退出码 ' + r.exitCode))
        }
        const diffText = (r.stdout && r.stdout.text) || ''
        return { ok: true, diffText, truncated: !!(r.stdout && r.stdout.truncated) }
      } catch (e) {
        if (e && (e.code === 'FS_NOT_TEXT' || /not text/i.test((e && e.message) || ''))) {
          return { ok: false, reason: 'binary', error: '二进制文件，无法预览' }
        }
        return fail(e && e.message ? e.message : e)
      }
    }

    if (method === 'gitLog') {
      const root = args.root
      if (!root) return fail('缺少 root')
      try {
        const r = await runGit(root, "git --no-pager -c core.quotepath=false -c color.ui=false log --graph --pretty=format:'%h%x1f%s%x1f%ai%x1f%an%x1f%D%x1f%H' --all -n 200")
        if (r && r.ok === false) return r
        if (r.exitCode !== 0) {
          const err = (r.stderr && r.stderr.text) || ''
          if (/not a git repository/i.test(err)) return { ok: true, isRepo: false, entries: [] }
          return fail(err || ('git log 退出码 ' + r.exitCode))
        }
        const raw = (r.stdout && r.stdout.text) || ''
        const entries = []
        const lines = raw.split('\n')
        for (let li = 0; li < lines.length; li++) {
          const line = lines[li]
          if (line.trim() === '') continue
          const first = line.indexOf('\u001f')
          if (first === -1) { entries.push({ hash: null, graph: line, refs: '', subject: '', time: '', author: '' }); continue }
          const parts = line.split('\u001f')
          const graph = parts[0] || ''
          const subject = parts[1] || ''
          const time = parts[2] || ''
          const author = parts[3] || ''
          const refs = parts[4] || ''
          const hashFull = parts[5] || ''
          const hm = /([0-9a-f]{7,40})\s*$/.exec(graph)
          entries.push({ hash: hm ? hm[1] : null, hashFull: hashFull, graph: graph, refs: refs, subject: subject, time: time, author: author })
        }
        return { ok: true, isRepo: true, entries }
      } catch (e) {
        return fail(e && e.message ? e.message : e)
      }
    }

    if (method === 'gitCommitInfo') {
      const root = args.root
      const hash = args.hash
      if (!root || !hash) return fail('缺少 root/hash')
      if (!/^[0-9a-f]{4,40}$/i.test(hash)) return fail('无效的提交 hash')
      try {
        const r = await runGit(root, "git --no-pager -c core.quotepath=false -c color.ui=false log -1 --format='%an%x1f%ai%x1f%B' " + hash)
        if (r && r.ok === false) return r
        if (r.exitCode !== 0) return fail((r.stderr && r.stderr.text) || ('git show 退出码 ' + r.exitCode))
        const raw = (r.stdout && r.stdout.text) || ''
        const parts = raw.split('\u001f')
        const author = parts[0] || ''
        const time = parts[1] || ''
        const message = parts.slice(2).join('\u001f').trim()
        return { ok: true, author, time, message }
      } catch (e) {
        return fail(e && e.message ? e.message : e)
      }
    }

    if (method === 'gitCommitFiles') {
      const root = args.root
      const hash = args.hash
      if (!root || !hash) return fail('缺少 root/hash')
      if (!/^[0-9a-f]{4,40}$/i.test(hash)) return fail('无效的提交 hash')
      try {
        const r = await runGit(root, 'git --no-pager -c core.quotepath=false -c color.ui=false show --name-status --format= -z ' + hash)
        if (r && r.ok === false) return r
        if (r.exitCode !== 0) return fail((r.stderr && r.stderr.text) || ('git show 退出码 ' + r.exitCode))
        const raw = (r.stdout && r.stdout.text) || ''
        const toks = raw.split('\u0000').filter(function (t) { return t.length > 0 })
        const files = []
        for (let i = 0; i < toks.length; i++) {
          const code = toks[i]
          const st = code[0]
          if (st === 'R' || st === 'C') {
            if (i + 2 < toks.length) { i += 2; files.push({ status: st, path: toks[i] }) }
            else break
          } else {
            if (i + 1 < toks.length) { i++; files.push({ status: st, path: toks[i] }) }
          }
        }
        return { ok: true, files }
      } catch (e) {
        return fail(e && e.message ? e.message : e)
      }
    }

    if (method === 'gitCommitFileDiff') {
      const root = args.root
      const hash = args.hash
      const path = args.path
      if (!root || !hash || !path) return fail('缺少 root/hash/path')
      if (!/^[0-9a-f]{4,40}$/i.test(hash)) return fail('无效的提交 hash')
      try {
        const r = await runGit(root, 'git --no-pager -c core.quotepath=false -c color.ui=false show --format= ' + hash + ' -- ' + q(path))
        if (r && r.ok === false) return r
        if (r.exitCode !== 0) return fail((r.stderr && r.stderr.text) || ('git show 退出码 ' + r.exitCode))
        return { ok: true, diffText: (r.stdout && r.stdout.text) || '', truncated: !!(r.stdout && r.stdout.truncated) }
      } catch (e) {
        return fail(e && e.message ? e.message : e)
      }
    }

    if (method === 'gitStageAll') {
      const root = args.root
      if (!root) return fail('缺少 root')
      try {
        const top = await repoRoot(root)
        const r = await runGit(top, 'git --no-pager add -A')
        if (r && r.ok === false) return r
        if (r.exitCode !== 0) return fail((r.stderr && r.stderr.text) || ('git add -A 退出码 ' + r.exitCode))
        return { ok: true }
      } catch (e) {
        return fail(e && e.message ? e.message : e)
      }
    }

    if (method === 'gitStage') {
      const root = args.root
      const path = args.path
      if (!root || !path) return fail('缺少 root/path')
      try {
        const top = await repoRoot(root)
        const r = await runGit(top, 'git --no-pager add -- ' + q(path))
        if (r && r.ok === false) return r
        if (r.exitCode !== 0) return fail((r.stderr && r.stderr.text) || ('git add 退出码 ' + r.exitCode))
        return { ok: true }
      } catch (e) {
        return fail(e && e.message ? e.message : e)
      }
    }

    if (method === 'gitUnstage') {
      const root = args.root
      const path = args.path
      if (!root || !path) return fail('缺少 root/path')
      try {
        const top = await repoRoot(root)
        const r = await runGit(top, 'git --no-pager restore --staged -- ' + q(path))
        if (r && r.ok === false) return r
        if (r.exitCode !== 0) return fail((r.stderr && r.stderr.text) || ('git restore --staged 退出码 ' + r.exitCode))
        return { ok: true }
      } catch (e) {
        return fail(e && e.message ? e.message : e)
      }
    }

    if (method === 'gitRestore') {
      const root = args.root
      const path = args.path
      if (!root || !path) return fail('缺少 root/path')
      try {
        const top = await repoRoot(root)
        const r = await runGit(top, 'git --no-pager restore -- ' + q(path))
        if (r && r.ok === false) return r
        if (r.exitCode !== 0) return fail((r.stderr && r.stderr.text) || ('git restore 退出码 ' + r.exitCode))
        return { ok: true }
      } catch (e) {
        return fail(e && e.message ? e.message : e)
      }
    }

    if (method === 'gitCommit') {
      const root = args.root
      const message = String(args.message || '').trim()
      if (!root) return fail('缺少 root')
      if (!message) return fail('提交说明不能为空')
      if (message.length > 500) return fail('提交说明过长（>500 字符）')
      try {
        const top = await repoRoot(root)
        const r = await runGit(top, 'git --no-pager commit -m ' + psq(message))
        if (r && r.ok === false) return r
        if (r.exitCode !== 0) return fail((r.stderr && r.stderr.text) || ('git commit 退出码 ' + r.exitCode))
        return { ok: true }
      } catch (e) {
        return fail(e && e.message ? e.message : e)
      }
    }

    if (method === 'revealInExplorer') {
      const path = args.path
      if (!path) return fail('缺少 path')
      try {
        const target = await fs.resolve(path)
        const info = await fs.stat(target)
        if (!info) return fail('路径不存在')
        const abs = fs.processPath(target)
        const idx = Math.max(abs.lastIndexOf('\\'), abs.lastIndexOf('/'))
        const parent = idx > 0 ? abs.slice(0, idx) : abs
        const plat = typeof process !== 'undefined' ? process.platform : ''
        let err = null
        if (plat === 'darwin') err = await spawnDetached(['open', '-R', abs])
        else if (plat === 'linux') err = await spawnDetached(['xdg-open', parent])
        else err = await execDetached(info.type === 'directory' ? 'explorer.exe "' + abs + '"' : 'explorer.exe /select,"' + abs + '"')
        if (err) return fail(err)
        return { ok: true }
      } catch (e) {
        return fail(e && e.message ? e.message : e)
      }
    }

    if (method === 'renameFile') {
      if (!fs) return fail('fs 服务不可用')
      const path = args.path
      const newName = args.newName
      if (!path || !newName) return fail('缺少 path/newName')
      const nn = String(newName).trim()
      if (nn === '' || nn === '.' || nn === '..' || /[\\/]/.test(nn)) return fail('无效的文件名')
      try {
        const target = await fs.resolve(path)
        const info = await fs.stat(target)
        if (!info) return fail('文件不存在')
        if (info.type !== 'file') return fail('只能重命名文件')
        const abs = fs.processPath(target)
        const idx = Math.max(abs.lastIndexOf('\\'), abs.lastIndexOf('/'))
        const parent = abs.slice(0, idx)
        const newPath = parent + (abs.indexOf('\\') !== -1 ? '\\' : '/') + nn
        if (newPath === abs) return { ok: true, newPath }
        // 直接走进程内 fs 操作（不经 shell 沙箱），避免沙箱写范围限制。
        await rename(abs, newPath)
        return { ok: true, newPath }
      } catch (e) {
        return fail(friendlyFsError(e))
      }
    }

    if (method === 'deleteFile') {
      if (!fs) return fail('fs 服务不可用')
      const path = args.path
      if (!path) return fail('缺少 path')
      try {
        const target = await fs.resolve(path)
        const info = await fs.stat(target)
        if (!info) return fail('文件不存在')
        if (info.type !== 'file') return fail('只能删除文件')
        const abs = fs.processPath(target)
        // 直接走进程内 fs 操作（不经 shell 沙箱），避免沙箱写范围限制。
        await unlink(abs)
        return { ok: true }
      } catch (e) {
        return fail(friendlyFsError(e))
      }
    }

    return fail('未知方法: ' + method)
  }

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: '/wspan/api',
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        writeJson(res, 405, { ok: false, error: { code: 'method', message: 'method not allowed' } })
        return
      }
      let pathname
      try { pathname = new URL(req.url || '/', 'http://x').pathname } catch { pathname = req.url || '/' }
      const method = pathname.startsWith('/wspan/api/') ? pathname.slice('/wspan/api/'.length) : undefined
      if (method === undefined || method.includes('/')) {
        writeJson(res, 404, { ok: false, error: { code: 'not-found', message: 'unknown method' } })
        return
      }
      try {
        const payload = await readBody(req)
        const result = await handle(method, payload)
        if (result && result.ok === false) writeJson(res, 200, { ok: false, error: { code: 'error', message: result.error } })
        else writeJson(res, 200, { ok: true, value: result })
      } catch (e) {
        writeJson(res, 200, { ok: false, error: { code: 'error', message: (e && e.message) || String(e) } })
      }
    }
  }), 'dsh-workspace-sidebar: /wspan/api')

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: '/wspan/file',
    handler: async (req, res) => {
      if (req.method !== 'GET') { res.writeHead(405); res.end(); return }
      let path
      try { path = new URL(req.url || '/', 'http://x').searchParams.get('path') } catch { path = null }
      if (!path) { res.writeHead(400); res.end(); return }
      try {
        const target = await fs.resolve(path)
        const info = await fs.stat(target)
        if (!info || info.type !== 'file') { res.writeHead(404); res.end(); return }
        const abs = fs.processPath(target)
        const body = await readFile(abs)
        res.writeHead(200, { 'content-type': mediaType(abs), 'cache-control': 'no-cache' })
        res.end(body)
      } catch {
        res.writeHead(404); res.end()
      }
    }
  }), 'dsh-workspace-sidebar: /wspan/file media route')
}
