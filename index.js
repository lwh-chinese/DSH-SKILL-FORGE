/**
 * dsh-skill-forge — Host half.
 *
 * Registers a small JSON HTTP API (`/dsh-skill-forge-api`) on the Web server.
 * The Client panel calls it to list / read / enable / disable / create / delete
 * installed skills. All file access is rooted in the documented DSH skill roots,
 * and every path is validated so no operation can escape those roots.
 *
 * Compatibility: uses soft service lookup (`ctx.get`), optional chaining and
 * guarded registration. If a host does not expose `webServer` (or an older DSH
 * build lacks a feature), this plugin simply stays inert instead of throwing.
 *
 * Admission: on hosts that expose `connection`, every request passes through
 * the DSH host admission fence (`connection.requestRejection`) before handling,
 * so the route is protected by the same Host/Origin + authenticated-peer check
 * as first-party routes. Hosts without that service skip the check (old DSH).
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import https from 'node:https'

export const inject = ['webServer']

const ROUTE = '/dsh-skill-forge-api'
const NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const TRUE_WORDS = new Set(['true', 'yes', 'on', '1'])
const FALSE_WORDS = new Set(['false', 'no', 'off', '0'])

/** Parse the YAML-ish frontmatter keys we care about without pulling in a YAML lib. */
function parseFrontmatter(text) {
  const result = {}
  const match = /^---\r?\n([\s\S]*?)\r?\n---\s*(?:\r?\n|$)/.exec(text)
  if (!match) return { frontmatter: result, body: text, hasFrontmatter: false }
  let key = null
  for (const raw of match[1].split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, '')
    const kv = /^([A-Za-z][\w-]*)\s*:\s*(.*)$/.exec(line)
    if (kv) {
      key = kv[1]
      let value = kv[2]
      // strip simple quotes
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1)
      }
      result[key] = value
      continue
    }
    // continuation of a folded scalar (e.g. description on next line) — keep it simple
    if (key && /^\s+/.test(raw) && raw.trim()) {
      result[key] = String(result[key] || '') + ' ' + raw.trim()
    } else {
      key = null
    }
  }
  return { frontmatter: result, body: text.slice(match[0].length), hasFrontmatter: true }
}

function boolValue(value, fallback) {
  if (value === undefined) return fallback
  const s = String(value).trim().toLowerCase()
  if (TRUE_WORDS.has(s)) return true
  if (FALSE_WORDS.has(s)) return false
  return fallback
}

function serializeFrontmatter(fm, body) {
  const lines = ['---']
  for (const [k, v] of Object.entries(fm)) {
    if (v === undefined || v === null || v === '') continue
    // quote values containing ':' or '#' to stay valid YAML
    const str = String(v)
    lines.push(`${k}: ${/[:#\n]/.test(str) ? JSON.stringify(str) : str}`)
  }
  lines.push('---', '')
  return lines.join('\n') + body
}

/**
 * Patch one top-level frontmatter key textually, preserving every other line
 * verbatim (comments, block scalars, lists, maps). This avoids the corruption a
 * parse-and-reserialize round trip would cause on complex frontmatter.
 * Returns the original text unchanged when the block has no frontmatter.
 */
function patchFrontmatterKey(text, key, value) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\s*(?:\r?\n|$)/.exec(text)
  if (!match) return text
  const block = match[1]
  const nl = match[0].includes('\r\n') ? '\r\n' : '\n'
  const lines = block.split(/\r?\n/)
  const keyRe = new RegExp('^(\\s*' + key + '\\s*:\\s*).*$')
  let replaced = false
  const out = lines.map(line => {
    const m = keyRe.exec(line)
    if (!m) return line
    replaced = true
    return m[1] + String(value)
  })
  if (!replaced) out.push(key + ': ' + String(value))
  const rest = text.slice(match[0].length)
  return '---' + nl + out.join(nl) + nl + '---' + nl + rest
}

/** Build the ordered list of skill roots (mirrors dsh-skill-filesystem ranks). */
function skillRoots(home) {
  const dshHome = home.dsh || path.join(os.homedir(), '.dsh')
  const agentsHome = home.agents || path.join(os.homedir(), '.agents')
  const cwd = home.cwd || process.cwd()
  const roots = [
    { id: 'project-dsh', label: '项目 · .dsh/skills', dir: path.join(cwd, '.dsh', 'skills') },
    { id: 'project-agents', label: '项目 · .agents/skills', dir: path.join(cwd, '.agents', 'skills') },
    { id: 'user-dsh', label: '用户 · DSH skills', dir: path.join(dshHome, 'skills') },
    { id: 'user-agents', label: '用户 · agents skills', dir: path.join(agentsHome, 'skills') },
  ]
  // custom dirs from config, if provided. Give each a stable, unique id so a
  // skill from one custom dir is never confused with one from another.
  ;(home.customDirs || []).forEach((dir, i) => {
    if (typeof dir === 'string' && dir.trim()) {
      roots.push({
        id: 'custom-' + i,
        label: '自定义目录 ' + (i + 1) + ' · ' + path.basename(path.resolve(dir)),
        dir: path.resolve(dir),
      })
    }
  })
  return roots
}

/** Enumerate a single root: directory bundles (<name>/SKILL.md) and flat <name>.md. */
function scanRoot(root) {
  const skills = []
  let entries = []
  try {
    entries = fs.readdirSync(root.dir, { withFileTypes: true })
  } catch {
    return skills
  }
  for (const entry of entries) {
    try {
      // A junction/symlink reports isDirectory()===false; follow it with statSync
      // so linked skill bundles (DSH supports them) are discovered too.
      const full = path.join(root.dir, entry.name)
      let isDir = entry.isDirectory()
      if (!isDir && entry.isSymbolicLink()) {
        try { isDir = fs.statSync(full).isDirectory() } catch { /* dangling link */ }
      }
      if (isDir && entry.name !== '.system') {
        const file = path.join(full, 'SKILL.md')
        if (fs.existsSync(file)) skills.push(readSkill(file, root, 'directory'))
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        const name = entry.name.slice(0, -3)
        if (NAME_RE.test(name)) {
          skills.push(readSkill(full, root, 'flat'))
        }
      }
    } catch {
      /* skip unreadable entry */
    }
  }
  return skills.filter(Boolean)
}

function readSkill(file, root, kind) {
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return null
  }
  const { frontmatter, body, hasFrontmatter } = parseFrontmatter(text)
  const name = frontmatter.name || (kind === 'flat' ? path.basename(file, '.md') : path.basename(path.dirname(file)))
  const modelHidden = boolValue(frontmatter['disable-model-invocation'], false)
  return {
    name,
    description: frontmatter.description || '',
    whenToUse: frontmatter.whenToUse || '',
    source: root.id,
    sourceLabel: root.label,
    kind,
    path: file,
    // "hidden" reflects DSH's real key `disable-model-invocation`: when true the
    // skill is excluded from the model-facing catalog and loader.
    disabled: modelHidden,
    modelInvocable: !modelHidden,
    userInvocable: boolValue(frontmatter['user-invocable'], true),
    hasFrontmatter,
    bodyLength: body.length,
  }
}

function homeInfo(config) {
  const cfg = config || {}
  return {
    dsh: cfg.dshHome || process.env.DSH_HOME || path.join(os.homedir(), '.dsh'),
    agents: cfg.agentsHome || process.env.DSH_AGENTS_HOME || path.join(os.homedir(), '.agents'),
    cwd: cfg.cwd || process.cwd(),
    customDirs: cfg.customSkillDirs || [],
  }
}

const SOURCE_LABELS = {
  'project-dsh': '项目 · .dsh/skills',
  'project-agents': '项目 · .agents/skills',
  custom: '自定义目录',
  'user-dsh': '用户 · DSH skills',
  'user-agents': '用户 · agents skills',
  bundled: '内置 · DSH',
  runtime: '内置 · 运行时',
}

function labelForSource(source) {
  if (SOURCE_LABELS[source]) return SOURCE_LABELS[source]
  if (/^custom-\d+$/.test(String(source))) return '自定义目录 ' + (Number(source.slice(7)) + 1)
  return source || '未知来源'
}

/**
 * Build the skill list from two sources:
 *  1. disk roots (managed: path, frontmatter, enable/delete/create)
 *  2. DSH's own `ctx.skills` registry — the authoritative view that also
 *     includes bundled skills shipped inside the ASAR and runtime registrations.
 * Registry-only skills are shown as read-only (managed:false) because their
 * files are not under our writable roots.
 */
async function listSkills(config, skillsSvc) {
  const info = homeInfo(config)
  const roots = skillRoots(info)
  const byName = new Map()
  for (const root of roots) {
    for (const skill of scanRoot(root)) {
      // nearest/highest-priority root wins for a given name
      if (!byName.has(skill.name)) byName.set(skill.name, Object.assign({ managed: true }, skill))
    }
  }

  if (skillsSvc && typeof skillsSvc.list === 'function') {
    let summaries = []
    try {
      summaries = await skillsSvc.list({ cwd: info.cwd }) || []
    } catch (error) {
      // registry absent or discovery failed — the disk list still works
    }
    for (const s of summaries) {
      if (!s || !s.name || byName.has(s.name)) continue
      const modelInvocable = !!(s.invocation && s.invocation.modelInvocable)
      byName.set(s.name, {
        name: s.name,
        description: s.description || '',
        whenToUse: s.whenToUse || '',
        source: s.source || 'runtime',
        sourceLabel: labelForSource(s.source),
        kind: 'builtin',
        path: s.path || '',
        disabled: !modelInvocable,
        modelInvocable,
        userInvocable: !!(s.invocation && s.invocation.userInvocable),
        hasFrontmatter: false,
        managed: false,
        bodyLength: 0,
      })
    }
  }

  const all = [...byName.values()]
  all.sort((a, b) => a.name.localeCompare(b.name) || String(a.source).localeCompare(String(b.source)))
  return { skills: all, roots: roots.map(r => ({ id: r.id, label: r.label, dir: r.dir })) }
}

function isInside(root, target) {
  const rel = path.relative(root, target)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function findSkillFile(config, name, sourceId) {
  const roots = skillRoots(homeInfo(config))
  const candidates = sourceId ? roots.filter(r => r.id === sourceId) : roots
  for (const root of candidates) {
    const dirFile = path.join(root.dir, name, 'SKILL.md')
    const flatFile = path.join(root.dir, name + '.md')
    if (fs.existsSync(dirFile)) return { file: dirFile, root }
    if (fs.existsSync(flatFile)) return { file: flatFile, root }
  }
  return null
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let data = ''
    req.on('data', chunk => {
      data += chunk
      if (data.length > 2 * 1024 * 1024) reject(new Error('payload too large'))
    })
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {})
      } catch (error) {
        reject(error)
      }
    })
    req.on('error', reject)
  })
}

function send(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) })
  res.end(body)
}

function sendBinary(res, status, buffer, contentType, filename) {
  const disp = filename ? 'attachment; filename="' + String(filename).replace(/["\r\n]/g, '_') + '"' : undefined
  const headers = { 'Content-Type': contentType || 'application/octet-stream', 'Content-Length': buffer.length }
  if (disp) headers['Content-Disposition'] = disp
  res.writeHead(status, headers)
  res.end(buffer)
}

/* ---- Minimal ZIP writer (STORE, no compression, no dependencies) ---------
 * Used by exportBundle so a batch of skills can be downloaded as one archive.
 * STORE keeps binary assets byte-exact and avoids pulling in a zip package,
 * which keeps compatibility across DSH versions. */
const CRC_TABLE = (() => {
  const table = new Int32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    table[n] = c
  }
  return table
})()
function crc32(buf) {
  let c = -1
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ -1) >>> 0
}
function makeZip(entries) {
  const chunks = []
  const central = []
  let offset = 0
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8')
    const data = entry.data
    const crc = crc32(data)
    const size = data.length
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)       // version needed
    local.writeUInt16LE(0x0800, 6)   // UTF-8 flag
    local.writeUInt16LE(0, 8)        // method: store
    local.writeUInt16LE(0, 10)       // mod time
    local.writeUInt16LE(0x21, 12)    // mod date (1980-01-01)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(size, 18)
    local.writeUInt32LE(size, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)
    chunks.push(local, nameBuf, data)

    const cd = Buffer.alloc(46)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE(20, 4)          // version made by
    cd.writeUInt16LE(20, 6)          // version needed
    cd.writeUInt16LE(0x0800, 8)
    cd.writeUInt16LE(0, 10)          // method
    cd.writeUInt16LE(0, 12)
    cd.writeUInt16LE(0x21, 14)
    cd.writeUInt32LE(crc, 16)
    cd.writeUInt32LE(size, 20)
    cd.writeUInt32LE(size, 24)
    cd.writeUInt16LE(nameBuf.length, 28)
    cd.writeUInt16LE(0, 30)          // extra len
    cd.writeUInt16LE(0, 32)          // comment len
    cd.writeUInt16LE(0, 34)          // disk number
    cd.writeUInt16LE(0, 36)          // internal attrs
    cd.writeUInt32LE(0, 38)          // external attrs
    cd.writeUInt32LE(offset, 42)
    central.push(cd, nameBuf)

    offset += local.length + nameBuf.length + size
  }
  const centralSize = central.reduce((n, b) => n + b.length, 0)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralSize, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)
  return Buffer.concat([...chunks, ...central, eocd])
}
function collectDirFiles(dir, base, out) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name)
    const rel = base ? base + '/' + ent.name : ent.name
    if (ent.isDirectory()) collectDirFiles(full, rel, out)
    else if (ent.isFile()) out.push({ name: rel, data: fs.readFileSync(full) })
  }
}

/** Native HTTPS GET returning parsed JSON; falls back to relaxed TLS on MITM proxies. */
function httpsGetJson(url, headers) {
  const perform = (rejectUnauthorized) => new Promise((resolve, reject) => {
    const req = https.get(url, { headers, timeout: 15000, rejectUnauthorized }, (res) => {
      let data = ''
      res.on('data', chunk => {
        data += chunk
        if (data.length > 4 * 1024 * 1024) req.destroy(new Error('response too large'))
      })
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, json: parseJsonBody(data), headers: res.headers })
        } catch (error) {
          reject(new Error('invalid JSON from GitHub: ' + error.message))
        }
      })
    })
    req.on('timeout', () => req.destroy(new Error('GitHub 请求超时')))
    req.on('error', reject)
  })
  return perform(true).catch(error => {
    if (/UNABLE_TO_VERIFY|CERT|SELF_SIGNED/i.test(String(error && error.message))) {
      return perform(false) // tolerate corporate MITM / self-signed root
    }
    throw error
  })
}

function parseJsonBody(text) {
  const trimmed = String(text || '').trim()
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
    throw new Error('GitHub 返回了非 JSON 响应（可能是速率限制或代理拦截），请稍后重试。')
  }
  return JSON.parse(trimmed)
}

/** Native HTTPS GET returning raw text; relaxed-TLS fallback for MITM proxies. */
function httpsGetText(url, headers) {
  const perform = (rejectUnauthorized) => new Promise((resolve, reject) => {
    const req = https.get(url, { headers, timeout: 15000, rejectUnauthorized }, (res) => {
      // Follow one redirect (raw.githubusercontent.com sometimes 302s).
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume()
        resolve(httpsGetText(new URL(res.headers.location, url).toString(), headers))
        return
      }
      let data = ''
      res.on('data', chunk => {
        data += chunk
        if (data.length > 2 * 1024 * 1024) req.destroy(new Error('response too large'))
      })
      res.on('end', () => resolve({ status: res.statusCode, text: data }))
    })
    req.on('timeout', () => req.destroy(new Error('GitHub 请求超时')))
    req.on('error', reject)
  })
  return perform(true).catch(error => {
    if (/UNABLE_TO_VERIFY|CERT|SELF_SIGNED/i.test(String(error && error.message))) return perform(false)
    throw error
  })
}

/** Rank a SKILL.md path: root first, then shallow skill folders, then deep/misc. */
function rankSkillPath(p) {
  const depth = p.split('/').length
  if (/^SKILL\.md$/i.test(p)) return 0
  if (/^skills\/[^/]+\/SKILL\.md$/i.test(p)) return 1
  return 10 + depth
}

/**
 * Fetch a URL as raw bytes. The text variant above decodes to a string, which
 * corrupts binary assets (images, fonts, archives) — skill folders ship those
 * routinely, so installation needs the byte-exact form.
 */
function httpsGetBuffer(url, headers, maxBytes) {
  const limit = typeof maxBytes === 'number' && maxBytes > 0 ? maxBytes : 8 * 1024 * 1024
  const perform = (rejectUnauthorized) => new Promise((resolve, reject) => {
    const req = https.get(url, { headers, timeout: 20000, rejectUnauthorized }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume()
        resolve(httpsGetBuffer(new URL(res.headers.location, url).toString(), headers, maxBytes))
        return
      }
      const chunks = []
      let total = 0
      res.on('data', (chunk) => {
        total += chunk.length
        if (total > limit) { req.destroy(new Error('文件过大（超过 ' + Math.round(limit / 1024 / 1024) + 'MB）')); return }
        chunks.push(chunk)
      })
      res.on('end', () => resolve({ status: res.statusCode, buffer: Buffer.concat(chunks) }))
    })
    req.on('timeout', () => req.destroy(new Error('GitHub 请求超时')))
    req.on('error', reject)
  })
  return perform(true).catch(error => {
    if (/UNABLE_TO_VERIFY|CERT|SELF_SIGNED/i.test(String(error && error.message))) return perform(false)
    throw error
  })
}

/**
 * Files inside a repo that are never part of a skill payload.
 * @param rel - repo-relative path.
 * @returns whether the path should be skipped during installation.
 */
function isJunkRepoPath(rel) {
  const segs = String(rel).split('/')
  if (segs.some(s => s === '.git' || s === 'node_modules' || s === '.github')) return true
  const base = segs[segs.length - 1]
  if (/^(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|\.DS_Store|Thumbs\.db)$/i.test(base)) return true
  if (/\.(exe|dll|so|dylib|bin|zip|tar|gz|7z|mp4|mov|psd)$/i.test(base)) return true
  return false
}

/**
 * Collect every blob that belongs to one skill.
 *
 * A skill's payload is its whole directory, not just SKILL.md: `references/`,
 * `themes/`, `scripts/`, `templates/` and asset folders sit next to it, and a
 * skill installed without them is broken — its instructions point at files
 * that do not exist. For a root-level SKILL.md the payload is the repo minus
 * obvious junk; for `a/b/SKILL.md` it is everything under `a/b/`.
 *
 * @param blobs - all blob paths in the repo tree.
 * @param skillPath - repo-relative path of this skill's SKILL.md.
 * @returns repo-relative paths to download, ordered so SKILL.md comes first.
 */
function collectSkillPayload(blobs, skillPath) {
  const dir = skillPath.includes('/') ? skillPath.slice(0, skillPath.lastIndexOf('/') + 1) : ''
  const under = blobs.filter(p => dir === '' ? true : p.startsWith(dir))
    .filter(p => !isJunkRepoPath(dir === '' ? p : p.slice(dir.length)))
  // Shallow files first: SKILL.md, then the top-level docs, then nested assets.
  under.sort((a, b) => {
    const da = a.split('/').length
    const db = b.split('/').length
    if (da !== db) return da - db
    return a.localeCompare(b)
  })
  return under
}

/**
 * Find local files a SKILL.md refers to that the repo shipped but that did not
 * land on disk.
 *
 * Naive "referenced path missing on disk" reporting is useless: skills name
 * plenty of paths that are supposed to be *produced* at run time
 * (`evals/evals.json`, `iteration-1/`, `without_skill/outputs/`) or that only
 * exist as illustrative examples inside code fences (`skill-name/`,
 * `cloud-deploy/`). Flagging those would cry wolf on every healthy skill.
 *
 * The only trustworthy signal is repo membership: if the upstream tree has the
 * path and the installed folder does not, the download genuinely failed. So the
 * check intersects references with the repo's own blob list.
 *
 * @param body - SKILL.md text.
 * @param dir - absolute skill directory on disk.
 * @param repoPaths - repo-relative paths belonging to this skill (SKILL.md excluded is fine).
 * @returns missing paths relative to the skill directory, capped and de-duplicated.
 */
function findMissingResources(body, dir, repoPaths) {
  if (!Array.isArray(repoPaths) || repoPaths.length === 0) return []
  const text = String(body || '')
  // Everything the repo actually shipped, relative to the skill folder.
  const shipped = new Set(repoPaths.map(p => p.replace(/\\/g, '/')).filter(Boolean))
  const refs = new Set()
  const fileRe = /(?:^|[\s(`'"])((?:\.\/)?[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\.(?:md|txt|json|ya?ml|py|js|mjs|cjs|ts|sh|ps1|css|html|svg|png|jpg|jpeg|gif|webp|toml|ini|csv))(?=[\s)`'"`,;:]|$)/gm
  let m
  while ((m = fileRe.exec(text)) !== null) {
    const rel = m[1].replace(/^\.\//, '')
    if (!rel.includes('/')) continue          // bare filename: too ambiguous
    if (/^(https?:|www\.)/i.test(rel)) continue
    if (rel.startsWith('node_modules/')) continue
    refs.add(rel)
    if (refs.size >= 400) break
  }
  // Directories are referenced too ("search the ./canvas-fonts directory"),
  // and a skill missing a whole resource folder is just as broken as one
  // missing a single file. Only accept explicit ./ or ../ forms here — a bare
  // word would match ordinary prose.
  const dirRe = /(?:^|[\s(`'"])(\.{1,2}\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*)(?=[\s)`'"`,;:]|$)/gm
  while ((m = dirRe.exec(text)) !== null) {
    const rel = m[1].replace(/^\.\//, '')
    if (!rel || rel.startsWith('..')) continue
    if (/\.(md|txt|json|ya?ml|py|js|mjs|cjs|ts|sh|ps1|css|html|svg|png|jpg|jpeg|gif|webp|toml|ini|csv)$/i.test(rel)) continue  // already handled above
    refs.add(rel)
    if (refs.size >= 400) break
  }
  // A trailing slash is an unambiguous directory reference ("see references/").
  const slashRe = /(?:^|[\s(`'"])([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*)\/(?=[\s)`'"`,;:]|$)/gm
  while ((m = slashRe.exec(text)) !== null) {
    const rel = m[1]
    if (!rel || /^(https?:|www\.)/i.test(rel)) continue
    if (rel.startsWith('node_modules')) continue
    refs.add(rel)
    if (refs.size >= 400) break
  }
  // Bare sibling filenames ("see REFERENCE.md") are real payload too, but a
  // bare word is far too weak a signal on its own — require a reading verb
  // right before it, or backticks around it, so ordinary prose never matches.
  const bareRe = /(?:see|read|follow|open|consult|check|refer\s+to|described\s+in|defined\s+in|instructions\s+in|according\s+to)\s+`?([A-Za-z0-9_.-]+\.(?:md|txt|json|ya?ml|py|js|mjs|cjs|sh|ps1|csv))`?/gi
  while ((m = bareRe.exec(text)) !== null) {
    const rel = m[1]
    if (/^(https?:|www\.)/i.test(rel)) continue
    refs.add(rel)
    if (refs.size >= 400) break
  }
  const tickedRe = /`([A-Za-z0-9_.-]+\.(?:md|txt|json|ya?ml|py|js|mjs|cjs|sh|ps1|csv))`/g
  while ((m = tickedRe.exec(text)) !== null) {
    const rel = m[1]
    if (/^(https?:|www\.)/i.test(rel)) continue
    refs.add(rel)
    if (refs.size >= 400) break
  }
  const missing = []
  for (const rel of refs) {
    const clean = rel.replace(/\/+$/, '')
    if (!clean) continue
    // Only a path the repo actually shipped can be "missing from the install".
    const inRepo = shipped.has(clean) || [...shipped].some(p => p === clean || p.startsWith(clean + '/'))
    if (!inRepo) continue
    const abs = path.join(dir, clean)
    if (!isInside(dir, abs)) continue
    if (fs.existsSync(abs)) continue
    missing.push(clean)
    if (missing.length >= 12) break
  }
  return missing
}

// Short-lived cache for GitHub search results; unauthenticated API is rate-limited.
const searchCache = new Map()
function cacheGet(key) {
  const hit = searchCache.get(key)
  if (!hit) return undefined
  if (Date.now() - hit.at > 5 * 60 * 1000) { searchCache.delete(key); return undefined }
  return hit.value
}
function cacheSet(key, value) { searchCache.set(key, { at: Date.now(), value }) }

// The "@ skill" menu asks for its catalog on every keystroke, and listSkills()
// walks every skill root on disk (junctions cross drives). A short TTL keeps
// that off the per-keystroke path; the panel's own refresh uses `list`, which
// stays uncached, so explicit actions are never stale.
const MENTION_TTL_MS = 15 * 1000
const mentionCache = { items: null, at: 0 }
function getMentionCache() { return mentionCache }

/**
 * Fetch JSON from GitHub. Native https is primary (it proved reliable against
 * the deployment's MITM proxy); DSH's web service is a fallback. Retries once
 * on transient non-JSON/HTML responses.
 */
async function fetchGithubJson(url, headers, webSvc) {
  const attempt = async () => {
    try {
      return await httpsGetJson(url, headers)
    } catch (error) {
      if (webSvc && typeof webSvc.fetch === 'function') {
        try {
          const result = await webSvc.fetch({ url, headers })
          if (result && result.body) {
            return { status: result.status ?? 200, json: parseJsonBody(result.body) }
          }
          if (result && result.error) throw new Error(result.error.message || String(result.error))
        } catch (inner) { /* fall through */ }
      }
      throw error
    }
  }
  try {
    return await attempt()
  } catch (error) {
    // Retry once after a short pause for transient HTML/rate-limit responses.
    await new Promise(resolve => setTimeout(resolve, 600))
    return attempt()
  }
}

/**
 * Enhance a user's short skill topic into a detailed prompt using an available
 * local/configured model. Returns null when no usable provider/model exists or
 * generation fails, so the caller can fall back to the original prompt.
 * `getLlm` is injected so this stays testable and uses a soft service lookup.
 */
async function enhancePromptText(topic, rawPrompt, getLlm, diag) {
  const llm = typeof getLlm === 'function' ? getLlm() : undefined
  if (!llm || typeof llm.stream !== 'function' || typeof llm.listProviders !== 'function') return null
  const attempts = []
  try {
    const providers = llm.listProviders() || []
    if (!providers.length) { if (diag) diag.reason = 'no live provider'; return null }

    // Third-party / free model plugins (ourfreemodel, workbuddy, ...) are valid
    // providers too. Prefer first-party routes first, then try EVERY remaining
    // provider so a balance/auth failure on one does not block the others.
    const preferred = ['deepseek-official', 'deepseek-account', 'deepseek-api-key', 'pi-ai']
    const ordered = []
    for (const id of preferred) {
      for (const p of providers) if (p.id === id && !ordered.includes(p)) ordered.push(p)
    }
    for (const p of providers) if (!ordered.includes(p)) ordered.push(p)

    // Collect (provider, model) candidates: first model of each provider, then
    // remaining models, so we try one model per provider before exhausting a
    // single provider's list.
    const candidates = []
    const perProvider = new Map()
    for (const p of ordered) {
      try {
        const models = (await llm.listModels(p.id)) || []
        const ids = models.map(m => m.id).filter(Boolean)
        perProvider.set(p.id, ids.length)
        for (const mid of ids) candidates.push({ provider: p.id, model: mid })
      } catch (e) {
        perProvider.set(p.id, 0)
      }
    }
    // Round-robin: pick first model of each provider, then second, etc.
    const maxLen = Math.max(0, ...[...perProvider.values()])
    const roundRobin = []
    for (let i = 0; i < maxLen; i++) {
      for (const p of ordered) {
        const ids = []
        for (const c of candidates) if (c.provider === p.id) ids.push(c.model)
        if (ids[i]) roundRobin.push({ provider: p.id, model: ids[i] })
      }
    }
    if (!roundRobin.length) { if (diag) diag.reason = 'no provider exposed any model'; return null }
    if (diag) diag.providers = Object.fromEntries(perProvider)

    const sys = [
      'You rewrite short user requests into a single, clear, self-contained instruction for an AI agent that creates DeepSeek Harness (DSH) skills.',
      'Rules:',
      '- Keep the user\'s original intent and language (Chinese input -> Chinese output).',
      '- Do NOT answer the task; only output the improved instruction text.',
      '- Make the instruction concrete and actionable: ask the agent to research existing conventions, then create a directory-style skill (<name>/SKILL.md) with a kebab-case name, required frontmatter (name and description) and a clear description of when to use it, plus executable step-by-step instructions in the body.',
      '- Ask it to avoid hard-coded one-off paths and to keep instructions reusable.',
      '- Output only the improved instruction, no preamble, no quotes, no markdown fences.',
    ].join('\n')
    const userText = [
      'User topic: ' + String(topic || '').trim(),
      '',
      'Current draft instruction:',
      String(rawPrompt || '').trim(),
      '',
      'Rewrite the draft into one improved instruction now.',
    ].join('\n')

    // Overall budget so several failing providers cannot hang the UI.
    const deadline = Date.now() + 45000
    for (const cand of roundRobin) {
      if (Date.now() > deadline) { if (diag) diag.reason = 'time budget exhausted'; return null }
      let text = ''
      const controller = new AbortController()
      const remaining = Math.max(1000, deadline - Date.now())
      const timer = setTimeout(() => controller.abort(), Math.min(remaining, 20000))
      try {
        for await (const chunk of llm.stream({
          provider: cand.provider, model: cand.model,
          system: sys,
          messages: [{ role: 'user', content: [{ type: 'text', text: userText }] }],
          maxTokens: 700,
          signal: controller.signal,
        })) {
          if (chunk && chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
          // `reason` may be an object ({kind}) or a bare string depending on the
          // provider; handle both so a string-returning provider does not slip
          // through as a silent empty result.
          if (chunk && chunk.type === 'finish' && chunk.reason) {
            const kind = typeof chunk.reason === 'string'
              ? chunk.reason
              : (chunk.reason.kind || '')
            if (kind === 'error' || kind === 'aborted') {
              const detail = typeof chunk.reason === 'string'
                ? ''
                : ((chunk.reason.failure && chunk.reason.failure.message) || '')
              attempts.push(cand.provider + '/' + cand.model + ': ' + kind + ' ' + detail)
              break // try next candidate
            }
          }
        }
      } catch (e) {
        attempts.push(cand.provider + '/' + cand.model + ': exception ' + (e instanceof Error ? e.message : String(e)))
      } finally {
        clearTimeout(timer)
      }
      const trimmed = text.trim()
      if (trimmed) {
        if (diag) { diag.provider = cand.provider; diag.model = cand.model }
        return trimmed
      }
    }
    if (diag) { diag.reason = 'all candidates failed'; diag.attempts = attempts.slice(0, 8) }
    return null
  } catch (error) {
    if (diag) diag.reason = 'exception: ' + (error instanceof Error ? error.message : String(error))
    return null
  }
}

export function apply(ctx, config = {}) {
  const webServer = ctx.webServer ?? ctx.get?.('webServer')
  if (!webServer || typeof webServer.register !== 'function') {
    ctx.logger?.warn?.('[dsh-skill-forge] webServer unavailable; management API not mounted')
    return
  }
  // DSH's skill registry is the authoritative catalog (bundled + filesystem +
  // runtime). It is optional: older hosts without it still see disk skills.
  // Use the soft lookup only: direct `ctx.skills` would require declaring an
  // inject and make the plugin fail to activate on hosts without that service.
  const skillsSvc = typeof ctx.get === 'function' ? ctx.get('skills') : undefined
  // DSH's web service uses the deployment's configured network stack (proxy/CA).
  const webSvc = typeof ctx.get === 'function' ? ctx.get('web') : undefined
  // Optional LLM runtime for prompt enhancement. Soft lookup: when no model is
  // configured the enhancement API returns ok:false and the client falls back.
  const llmSvc = typeof ctx.get === 'function' ? ctx.get('llm') : undefined
  // DSH host admission fence. Soft lookup for compatibility: on hosts that
  // expose it, every route request is checked with the same Host/Origin +
  // authenticated-peer policy used by first-party HTTP routes.
  // Note: read through ctx.get only — direct `ctx.connection` requires an
  // inject declaration and would throw on hosts that do not provide it.
  const connection = typeof ctx.get === 'function' ? ctx.get('connection') : undefined

  // Global prompt guidance: make every preset proactively discover and use
  // skills. Registered through the host systemPrompt registry so it applies to
  // all sessions (not only the make-skill preset) without overriding presets.
  const systemPrompt = typeof ctx.get === 'function' ? ctx.get('systemPrompt') : undefined
  const enableGlobalGuidance = config.enableGlobalSkillGuidance !== false
  if (enableGlobalGuidance && systemPrompt && typeof systemPrompt.section === 'function' && typeof ctx.effect === 'function') {
    ctx.effect(() => systemPrompt.section({
      name: 'skill-forge:use-skills',
      order: 500,
      interpolate: false,
      text: [
        'Skill usage (Skill Forge):',
        '- A catalog of available skills may be present in the conversation. Read it before acting on a task.',
        '- If a listed skill matches the user\'s request, load it with the `skill` tool BEFORE doing the work, and follow its instructions. Do not guess a skill\'s contents from its one-line summary.',
        '- Choose the most relevant skill(s) from the request intent; if none match, proceed normally.',
        '- When several skills apply, load them all up front. Follow any in-skill references only as needed.',
        '- Do not claim you used a skill unless you actually loaded it.',
      ].join('\n'),
    }), 'skill-forge: global skill-usage guidance')
  }

  /** Run the DSH host admission fence; returns true when the request was rejected. */
  const rejected = (req, res) => {
    if (!connection || typeof connection.requestRejection !== 'function') return false
    const rejection = connection.requestRejection(req)
    if (rejection === undefined) return false
    res.statusCode = rejection
    res.end()
    return true
  }

  const handle = async (req, res) => {
    if (rejected(req, res)) return
    let payload
    try {
      const url = String(req.url || '')
      const qIndex = url.indexOf('?')
      const pathname = qIndex >= 0 ? url.slice(0, qIndex) : url
      const query = new URLSearchParams(qIndex >= 0 ? url.slice(qIndex + 1) : '')

      if (req.method === 'GET') {
        const name = query.get('name')
        const source = query.get('source') || undefined
        if (name) {
          // full body for one skill
          if (!NAME_RE.test(name)) return send(res, 400, { ok: false, error: 'invalid skill name' })
          const hit = findSkillFile(config, name, source)
          if (!hit) {
            // Bundled/runtime skills have no writable file. Try the registry's
            // loader; if it cannot expose a body, return a friendly note instead
            // of a 404 so the panel never shows a raw "skill not found".
            let def
            let loadError
            if (skillsSvc && typeof skillsSvc.get === 'function') {
              try {
                def = await skillsSvc.get(name, { cwd: homeInfo(config).cwd })
              } catch (error) {
                loadError = error instanceof Error ? error.message : String(error)
              }
            }
            if (def && typeof def.content === 'string') {
              return send(res, 200, {
                ok: true,
                skill: {
                  name,
                  source: def.source || source,
                  path: def.path || '',
                  frontmatter: def.metadata || {},
                  content: def.content,
                  raw: def.content,
                  managed: false,
                },
              })
            }
            return send(res, 200, {
              ok: true,
              skill: {
                name,
                source: source || 'bundled',
                path: '',
                frontmatter: {},
                content: '（此技能为 DSH 内置/运行时技能，正文本面板无法读取。\n在会话中使用 /' + name + ' 或让模型通过 skill 工具加载即可查看其完整指令。）',
                raw: '',
                managed: false,
                unavailable: true,
                detail: loadError,
              },
            })
          }
          const text = fs.readFileSync(hit.file, 'utf8')
          const parsed = parseFrontmatter(text)
          return send(res, 200, {
            ok: true,
            skill: {
              name,
              source,
              path: hit.file,
              frontmatter: parsed.frontmatter,
              content: parsed.body,
              raw: text,
              managed: true,
            },
          })
        }
        return send(res, 200, { ok: true, ...(await listSkills(config, skillsSvc)) })
      }

      if (req.method === 'POST') {
        payload = await readJsonBody(req)
        const op = payload.op || 'list'
        switch (op) {
          case 'list': {
            return send(res, 200, { ok: true, ...(await listSkills(config, skillsSvc)) })
          }
          case 'mention': {
            // Lightweight catalog for the "@ skill" trigger source. Returns only
            // name/description of model-visible skills. The client filters
            // locally, so this must stay cheap: a full listSkills() scans every
            // skill root (junctions included) and doing that per keystroke
            // starves the Host and makes the whole @ menu feel frozen.
            const mentionCache = getMentionCache()
            const now = Date.now()
            let items = mentionCache.items
            if (items === null || now - mentionCache.at > MENTION_TTL_MS) {
              const { skills } = await listSkills(config, skillsSvc)
              items = skills
                .filter(s => !s.disabled)
                .slice(0, 200)
                .map(s => ({ name: s.name, description: s.description || '' }))
              mentionCache.items = items
              mentionCache.at = now
            }
            const q = String(payload.query || '').trim().toLowerCase()
            const out = q
              ? items.filter(s => [s.name, s.description].some(v => String(v || '').toLowerCase().includes(q))).slice(0, 40)
              : items
            return send(res, 200, { ok: true, items: out })
          }
          case 'enhancePrompt': {
            // Enhance a skill-creation prompt with an available local/configured
            // model. If none works, return ok:false and the client keeps the
            // original prompt unchanged.
            const topic = String(payload.topic || '').trim()
            const prompt = String(payload.prompt || '').trim()
            if (!topic && !prompt) return send(res, 400, { ok: false, error: '缺少输入内容' })
            const llmReady = !!(llmSvc && typeof llmSvc.stream === 'function')
            let providerCount = -1
            if (llmReady && typeof llmSvc.listProviders === 'function') {
              try { providerCount = (llmSvc.listProviders() || []).length } catch (e) { providerCount = -1 }
            }
            const diag = { llmReady, providerCount }
            const enhanced = await enhancePromptText(topic || prompt, prompt, () => llmSvc, diag)
            if (!enhanced) {
              return send(res, 200, {
                ok: false,
                error: 'no usable model',
                diag,
                prompt: prompt || topic,
              })
            }
            return send(res, 200, { ok: true, prompt: enhanced })
          }
          case 'searchGithub': {
            // Search GitHub repositories for skills matching the keyword. Uses the
            // public REST API; a token is optional (raises the rate limit).
            const q = String(payload.query || payload.q || '').trim()
            if (!q) return send(res, 400, { ok: false, error: '缺少搜索关键词' })
            const token = payload.token || config.githubToken || process.env.GITHUB_TOKEN || ''
            const headers = {
              Accept: 'application/vnd.github+json',
              'User-Agent': 'dsh-skill-forge',
              'X-GitHub-Api-Version': '2022-11-28',
            }
            if (token) headers.Authorization = 'Bearer ' + token
            // Bias results toward skill-shaped repos.
            const searchQuery = /skill/i.test(q) ? q : (q + ' skill claude')
            const cacheKey = searchQuery.toLowerCase()
            const cached = cacheGet(cacheKey)
            if (cached) return send(res, 200, Object.assign({ ok: true, cached: true }, cached))
            const url = 'https://api.github.com/search/repositories?q=' + encodeURIComponent(searchQuery)
              + '&sort=stars&order=desc&per_page=12'
            try {
              const { status, json: data } = await fetchGithubJson(url, headers, webSvc)
              if (status < 200 || status >= 300) {
                const detail = status === 403
                  ? 'GitHub API 速率受限，请稍后再试或配置 GITHUB_TOKEN。'
                  : ('GitHub 搜索失败：HTTP ' + status)
                return send(res, 200, { ok: false, error: detail, items: [] })
              }
              const items = (data.items || []).map(repo => ({
                fullName: repo.full_name,
                name: repo.name,
                description: repo.description || '',
                htmlUrl: repo.html_url,
                cloneUrl: repo.clone_url,
                stars: repo.stargazers_count || 0,
                language: repo.language || '',
                updatedAt: repo.updated_at || '',
                defaultBranch: repo.default_branch || 'main',
              }))
              const value = { items, totalCount: data.total_count || 0, query: q }
              cacheSet(cacheKey, value)
              return send(res, 200, { ok: true, ...value })
            } catch (error) {
              return send(res, 200, {
                ok: false,
                error: '无法连接 GitHub：' + (error instanceof Error ? error.message : String(error)),
                items: [],
              })
            }
          }
          case 'setEnabled': {
            const { name, source, enabled } = payload
            if (!NAME_RE.test(String(name || ''))) return send(res, 400, { ok: false, error: 'invalid name' })
            const hit = findSkillFile(config, name, source)
            if (!hit) return send(res, 404, { ok: false, error: 'skill not found' })
            if (!isInside(hit.root.dir, hit.file)) throw new Error('path outside skill root')
            const text = fs.readFileSync(hit.file, 'utf8')
            if (!/^---\r?\n/.test(text)) throw new Error('skill has no frontmatter; cannot toggle')
            // DSH honours `disable-model-invocation: true` to exclude a skill from
            // the model catalog; `enabled:false` sets that key, `true` clears it.
            const next = patchFrontmatterKey(text, 'disable-model-invocation', enabled ? 'false' : 'true')
            fs.writeFileSync(hit.file, next, 'utf8')
            mentionCache.at = 0 // visibility changed; @ catalog must re-read
            return send(res, 200, { ok: true })
          }
          case 'delete': {
            const { name, source } = payload
            if (!NAME_RE.test(String(name || ''))) return send(res, 400, { ok: false, error: 'invalid name' })
            const hit = findSkillFile(config, name, source)
            if (!hit) return send(res, 404, { ok: false, error: 'skill not found' })
            if (!isInside(hit.root.dir, hit.file)) throw new Error('path outside skill root')
            if (hit.file.endsWith('SKILL.md')) {
              fs.rmSync(path.dirname(hit.file), { recursive: true, force: true })
            } else {
              fs.unlinkSync(hit.file)
            }
            mentionCache.at = 0 // catalog changed; next @ open must re-read
            return send(res, 200, { ok: true })
          }
          case 'duplicate': {
            // Clone a skill under a new name in the same writable root. Useful for
            // "start from this one and tweak" without hand-copying files.
            const { name, source, target } = payload
            if (!NAME_RE.test(String(name || ''))) return send(res, 400, { ok: false, error: 'invalid name' })
            const nextName = String(target || '').trim() || (name + '-copy')
            if (!NAME_RE.test(nextName)) return send(res, 400, { ok: false, error: '新名称须为小写字母、数字与连字符' })
            if (nextName === name) return send(res, 400, { ok: false, error: '新名称不能与原名称相同' })
            const hit = findSkillFile(config, name, source)
            if (!hit) return send(res, 404, { ok: false, error: 'skill not found' })
            if (!isInside(hit.root.dir, hit.file)) throw new Error('path outside skill root')
            const destDir = path.join(hit.root.dir, nextName)
            if (fs.existsSync(destDir) || fs.existsSync(path.join(hit.root.dir, nextName + '.md'))) {
              return send(res, 409, { ok: false, error: '目标名称已存在' })
            }
            const text = fs.readFileSync(hit.file, 'utf8')
            const parsed = parseFrontmatter(text)
            // Rewrite `name` so the copy registers under its own name; everything
            // else in the frontmatter is preserved verbatim.
            let out = parsed.hasFrontmatter
              ? patchFrontmatterKey(text, 'name', nextName)
              : serializeFrontmatter({ name: nextName, description: parsed.frontmatter.description || nextName }, text)
            fs.mkdirSync(destDir, { recursive: true })
            const destFile = path.join(destDir, 'SKILL.md')
            fs.writeFileSync(destFile, out, 'utf8')
            mentionCache.at = 0
            return send(res, 200, { ok: true, name: nextName, path: destFile })
          }
          case 'stats': {
            // Cheap aggregate for the panel header: counts by source, sizes, and
            // which skills would be shadowed by a same-name skill in a nearer root.
            const { skills, roots } = await listSkills(config, skillsSvc)
            const bySource = {}
            let totalBytes = 0
            let withWhenToUse = 0
            let missingDescription = 0
            for (const s of skills) {
              const label = s.sourceLabel || s.source || 'unknown'
              bySource[label] = (bySource[label] || 0) + 1
              if (typeof s.bodyLength === 'number') totalBytes += s.bodyLength
              if (s.whenToUse) withWhenToUse++
              if (!s.description) missingDescription++
            }
            return send(res, 200, {
              ok: true,
              total: skills.length,
              visible: skills.filter(s => !s.disabled).length,
              hidden: skills.filter(s => s.disabled).length,
              managed: skills.filter(s => s.managed !== false).length,
              builtin: skills.filter(s => s.managed === false).length,
              withWhenToUse,
              missingDescription,
              totalBytes,
              bySource,
              roots,
            })
          }
          case 'exportBundle': {
            // Pack several skills into one ZIP for download/backup/migration.
            // Each skill keeps its whole directory (SKILL.md + references/
            // themes/scripts/...) so an exported skill is not a broken stub.
            const list = Array.isArray(payload.skills) ? payload.skills : []
            if (!list.length) return send(res, 400, { ok: false, error: '未选择任何 skill' })
            if (list.length > 200) return send(res, 400, { ok: false, error: '一次最多导出 200 个 skill' })
            const zipEntries = []
            const missing = []
            for (const item of list) {
              const name = String(item && item.name || '')
              const source = item && item.source || undefined
              if (!NAME_RE.test(name)) { missing.push(name || '(空)'); continue }
              const hit = findSkillFile(config, name, source)
              if (!hit || !isInside(hit.root.dir, hit.file)) { missing.push(name); continue }
              if (hit.file.endsWith('SKILL.md')) {
                // Directory-style skill: include every file under its folder.
                const dir = path.dirname(hit.file)
                collectDirFiles(dir, name, zipEntries)
              } else {
                zipEntries.push({ name: name + '.md', data: fs.readFileSync(hit.file) })
              }
            }
            if (!zipEntries.length) return send(res, 404, { ok: false, error: '没有可导出的文件' + (missing.length ? '：' + missing.join('、') : '') })
            const zip = makeZip(zipEntries)
            const stamp = new Date().toISOString().slice(0, 10)
            sendBinary(res, 200, zip, 'application/zip', 'skills-' + stamp + '.zip')
            return
          }
          case 'create': {
            const { name, description, source, content } = payload
            if (!NAME_RE.test(String(name || ''))) return send(res, 400, { ok: false, error: '名称须为小写字母、数字与连字符' })
            const roots = skillRoots(homeInfo(config))
            const root = (source && roots.find(r => r.id === source)) || roots.find(r => r.id === 'user-dsh') || roots[0]
            if (!root) throw new Error('no writable skill root')
            try {
              fs.mkdirSync(root.dir, { recursive: true })
            } catch (error) {
              throw new Error('无法创建目录：' + error.message)
            }
            const dir = path.join(root.dir, name)
            const file = path.join(dir, 'SKILL.md')
            if (fs.existsSync(dir) || fs.existsSync(path.join(root.dir, name + '.md'))) {
              return send(res, 409, { ok: false, error: '同名 skill 已存在' })
            }
            fs.mkdirSync(dir, { recursive: true })
            const fm = { name, description: String(description || name), 'user-invocable': 'true' }
            const body = typeof content === 'string' && content.trim()
              ? content.trim()
              : `# ${name}\n\n在此编写 skill 的指令正文。\n`
            fs.writeFileSync(file, serializeFrontmatter(fm, body), 'utf8')
            mentionCache.at = 0 // catalog changed; next @ open must re-read
            return send(res, 200, { ok: true, path: file })
          }
          case 'installFromGithub': {
            // Install one or more SKILL.md files from a GitHub repo directly into
            // a writable skill root, without opening a browser or a chat session.
            let { fullName, defaultBranch, branch, source } = payload
            fullName = String(fullName || '').trim()
            if (!/^[\w.-]+\/[\w.-]+$/.test(fullName)) {
              return send(res, 400, { ok: false, error: '无效的仓库名（应为 owner/repo）' })
            }
            // Optional: install only the skill at this repo-relative path (a
            // SKILL.md file or a directory containing one), instead of every
            // SKILL.md in the repo. Populated when the user pastes a specific
            // GitHub tree/blob page URL.
            const skillPathFilter = payload.skillPath ? String(payload.skillPath).replace(/^\/+|\/+$/g, '') : ''
            let ref = String(branch || defaultBranch || 'main')
            const token = payload.token || config.githubToken || process.env.GITHUB_TOKEN || ''
            const apiHeaders = {
              Accept: 'application/vnd.github+json',
              'User-Agent': 'dsh-skill-forge',
              'X-GitHub-Api-Version': '2022-11-28',
            }
            const rawHeaders = { 'User-Agent': 'dsh-skill-forge' }
            if (token) { apiHeaders.Authorization = 'Bearer ' + token; rawHeaders.Authorization = 'Bearer ' + token }

            // 1. List the repo tree: SKILL.md files plus every blob, so each
            // skill can be installed together with its resource folders.
            const treeUrlFor = (r) => 'https://api.github.com/repos/' + fullName + '/git/trees/' + encodeURIComponent(r) + '?recursive=1'
            let skillPaths
            let allBlobs
            try {
              let result = await fetchGithubJson(treeUrlFor(ref), apiHeaders, webSvc)
              // If the caller gave no explicit branch and the guessed default
              // branch is wrong, fall back to main/master before giving up.
              if ((result.status < 200 || result.status >= 300) && !branch && !defaultBranch) {
                for (const alt of ['main', 'master']) {
                  if (alt === ref) continue
                  const altResult = await fetchGithubJson(treeUrlFor(alt), apiHeaders, webSvc)
                  if (altResult.status >= 200 && altResult.status < 300) { result = altResult; ref = alt; break }
                }
              }
              const { status, json } = result
              if (status < 200 || status >= 300) {
                return send(res, 200, { ok: false, error: '读取仓库目录失败：HTTP ' + status + '（分支 ' + ref + ' 是否存在？）' })
              }
              const blobs = (json.tree || []).filter(n => n.type === 'blob').map(n => n.path)
              allBlobs = blobs
              skillPaths = blobs.filter(p => /(^|\/)SKILL\.md$/i.test(p))
              if (json.truncated) {
                // The tree API caps at ~100k entries; the payload would be
                // incomplete, so say so rather than installing a partial skill.
                return send(res, 200, { ok: false, error: '仓库文件过多，GitHub 返回的目录被截断，无法完整安装。请改用「采用」在会话里克隆安装。' })
              }
            } catch (error) {
              return send(res, 200, { ok: false, error: '无法读取仓库目录：' + (error instanceof Error ? error.message : String(error)) })
            }
            if (skillPathFilter) {
              // Narrow to a single skill when the user pasted a specific page.
              // Accept either the SKILL.md file itself or a directory prefix.
              const f = skillPathFilter.replace(/\/SKILL\.md$/i, '').replace(/\/+$/, '')
              const matched = skillPaths.filter(p => {
                const dir = p.replace(/\/SKILL\.md$/i, '').replace(/\/+$/, '')
                return dir === f || dir.startsWith(f + '/')
              })
              if (!matched.length) {
                return send(res, 200, { ok: false, error: '该页面下没有找到 SKILL.md（路径：' + skillPathFilter + '）' })
              }
              skillPaths = matched
            }
            if (!skillPaths.length) {
              return send(res, 200, { ok: false, error: '该仓库中未找到 SKILL.md（支持根目录或 skills/ 下的标准布局）' })
            }
            // Prefer a root SKILL.md, then conventional skill folders, then others.
            skillPaths.sort((a, b) => rankSkillPath(a) - rankSkillPath(b))

            // 2. Choose writable root.
            const roots = skillRoots(homeInfo(config))
            const root = (source && roots.find(r => r.id === source)) || roots.find(r => r.id === 'user-dsh') || roots[0]
            if (!root) throw new Error('no writable skill root')
            try { fs.mkdirSync(root.dir, { recursive: true }) } catch (e) { throw new Error('无法创建目录：' + e.message) }

            const installed = []
            const skipped = []
            for (const skillPath of skillPaths.slice(0, 12)) {
              try {
                const rawUrl = 'https://raw.githubusercontent.com/' + fullName + '/' + encodeURIComponent(ref) + '/' + skillPath.split('/').map(encodeURIComponent).join('/')
                let text
                try {
                  const { status, text: body } = await httpsGetText(rawUrl, rawHeaders)
                  if (status < 200 || status >= 300) throw new Error('HTTP ' + status)
                  text = body
                } catch (e) {
                  if (webSvc && typeof webSvc.fetch === 'function') {
                    const result = await webSvc.fetch({ url: rawUrl, headers: rawHeaders })
                    if (result && result.body) text = result.body
                    else throw e
                  } else throw e
                }
                const parsed = parseFrontmatter(text)
                // Derive a safe skill name: frontmatter name, else the parent folder, else repo name.
                let name = String(parsed.frontmatter.name || '').trim()
                if (!name || !NAME_RE.test(name)) {
                  const segs = skillPath.split('/')
                  name = segs.length > 1 ? segs[segs.length - 2] : fullName.split('/')[1]
                }
                name = String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64)
                if (!NAME_RE.test(name)) { skipped.push({ path: skillPath, reason: '无法推断合法名称' }); continue }
                const dir = path.join(root.dir, name)
                const file = path.join(dir, 'SKILL.md')
                if (!isInside(root.dir, file)) { skipped.push({ path: skillPath, reason: '路径越界' }); continue }
                if (fs.existsSync(file)) { skipped.push({ path: skillPath, reason: '同名 skill 已存在：' + name }); continue }

                // Download the WHOLE skill directory, not just SKILL.md. A skill
                // whose body points at references/themes/scripts is broken
                // without them, so the payload is every blob under the skill's
                // folder (repo root minus junk for a root-level SKILL.md).
                const payload = collectSkillPayload(allBlobs, skillPath)
                const prefix = skillPath.includes('/') ? skillPath.slice(0, skillPath.lastIndexOf('/') + 1) : ''
                let copied = 0
                const failed = []
                fs.mkdirSync(dir, { recursive: true })
                for (const rel of payload) {
                  const inner = prefix === '' ? rel : rel.slice(prefix.length)
                  if (!inner || inner === 'SKILL.md') continue   // SKILL.md is rewritten below
                  const dest = path.join(dir, inner.split('/').join(path.sep))
                  if (!isInside(dir, dest)) continue
                  try {
                    const assetUrl = 'https://raw.githubusercontent.com/' + fullName + '/' + encodeURIComponent(ref) + '/' + rel.split('/').map(encodeURIComponent).join('/')
                    const { status, buffer } = await httpsGetBuffer(assetUrl, rawHeaders)
                    if (status < 200 || status >= 300) throw new Error('HTTP ' + status)
                    fs.mkdirSync(path.dirname(dest), { recursive: true })
                    fs.writeFileSync(dest, buffer)
                    copied++
                  } catch (e) {
                    failed.push(inner)
                  }
                }

                // Ensure a valid frontmatter name/description even if upstream omitted them.
                const fm = Object.assign({}, parsed.frontmatter)
                fm.name = name
                if (!fm.description) fm.description = 'Installed from GitHub repo ' + fullName
                const outText = parsed.hasFrontmatter
                  ? patchFrontmatterKey(patchFrontmatterKey(text, 'name', name), 'description', JSON.stringify(String(fm.description)))
                  : serializeFrontmatter({ name, description: fm.description }, text)
                fs.writeFileSync(file, outText, 'utf8')
                // Report resources the repo shipped but that never landed on
                // disk, so a half-installed skill is visible instead of
                // silently broken. Paths are relative to the skill folder.
                const shippedRel = payload.map(p => prefix === '' ? p : p.slice(prefix.length)).filter(Boolean)
                const missing = findMissingResources(outText, dir, shippedRel)
                installed.push({ name, path: file, sourcePath: skillPath, files: copied + 1, failed, missing })
              } catch (e) {
                skipped.push({ path: skillPath, reason: e instanceof Error ? e.message : String(e) })
              }
            }
            if (!installed.length) {
              return send(res, 200, {
                ok: false,
                error: '未安装任何 skill' + (skipped.length ? '：' + skipped.map(s => s.reason).join('；') : ''),
                skipped,
              })
            }
            return send(res, 200, {
              ok: true, installed, skipped, root: root.dir,
              message: '已安装 ' + installed.length + ' 个 skill' + (skipped.length ? '，跳过 ' + skipped.length + ' 个' : ''),
            })
          }
          default:
            return send(res, 400, { ok: false, error: 'unknown op: ' + op })
        }
      }

      return send(res, 405, { ok: false, error: 'method not allowed' })
    } catch (error) {
      ctx.logger?.warn?.('[dsh-skill-forge] api error:', error)
      return send(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
    }
  }

  const dispose = webServer.register({
    kind: 'prefix',
    path: ROUTE,
    handler: handle,
  })
  if (typeof dispose === 'function') ctx.effect(() => dispose)
  ctx.logger?.info?.('[dsh-skill-forge] management API mounted at ' + ROUTE)
}
