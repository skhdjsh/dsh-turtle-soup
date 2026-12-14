#!/usr/bin/env node
/**
 * 海龟汤常驻引擎：网页 / QQ / 公众号都连它。
 *
 *   node engine/server.mjs            # 默认 127.0.0.1:8800
 *   PORT=9000 node engine/server.mjs
 *   PUBLIC=1 node engine/server.mjs   # 监听 0.0.0.0（隧道/VPS 用）
 *
 * 题库、计分、评分全部复用插件本体（../index.js），数据仍在 ~/.dsh/turtle-soup/。
 * 汤底只留在服务端，绝不下发给客户端。
 */
import { createServer } from 'node:http'
import { createHmac, randomBytes, randomInt, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import {
  dataDir, readJson, writeJson, activeBank, findByKey, stars, budgetOf,
  hintsAllowedFor, clamp, qualityOf, needsReview, weightedPick, scoreOf, loadBank,
  calibratePuzzles, reportPuzzle, makeCard, submitPuzzle,
  loadPending, pendingPath, markSubmission,
} from '../index.js'

const PORT = Number(process.env.PORT || 8800)
const HOST = process.env.PUBLIC === '1' ? '0.0.0.0' : '127.0.0.1'
const KEY_FILE = process.env.DEEPSEEK_KEY_FILE || 'C:\\dafeiyu\\private\\deepseek-key.txt'

const SESSIONS = () => join(dataDir(), 'engine-sessions.json')
const LEDGER = () => join(dataDir(), 'engine-ledger.json')

// ---------- 小工具 ----------

const loadSessions = () => readJson(SESSIONS(), {})
const saveSessions = (s) => writeJson(SESSIONS(), s)
const loadLedger = () => readJson(LEDGER(), {})

// ---------- 账号 ----------

const USERS = () => join(dataDir(), 'users.json')
const AUTH_SECRET = () => join(dataDir(), 'auth-secret.json')
const loadUsers = () => readJson(USERS(), { users: [] })
const saveUsers = (data) => writeJson(USERS(), data)

let cachedSecret = ''
function authSecret() {
  if (cachedSecret) return cachedSecret
  const saved = readJson(AUTH_SECRET(), null)
  if (saved && saved.secret) return (cachedSecret = saved.secret)
  const s = randomBytes(32).toString('hex')
  writeJson(AUTH_SECRET(), { secret: s })
  return (cachedSecret = s)
}

function hashPassword(password, salt = randomBytes(16).toString('hex')) {
  return { salt, hash: scryptSync(String(password), salt, 32).toString('hex') }
}

function checkPassword(user, password) {
  try {
    const actual = scryptSync(String(password), user.salt, 32)
    const expect = Buffer.from(user.hash, 'hex')
    return actual.length === expect.length && timingSafeEqual(actual, expect)
  } catch {
    return false
  }
}

function publicUser(u) {
  return {
    id: u.id, username: u.username, nickname: u.nickname || u.username,
    role: u.role, createdAt: u.createdAt, hasRecovery: !!u.recoveryHash,
    games: u.games || 0, solved: u.solved || 0, best: u.best || 0,
    dailyStreak: u.dailyStreak || 0,
    qqBound: !!u.qq, qqTail: u.qq ? String(u.qq).slice(-4) : '',
  }
}

function normalizeRecovery(code) {
  return String(code || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase()
}

function newRecoveryCode() {
  const raw = randomBytes(4).toString('hex').toUpperCase()
  const code = `${raw.slice(0, 4)}-${raw.slice(4)}`
  const { salt, hash } = hashPassword(normalizeRecovery(code))
  return { code, salt, hash }
}

function signToken(user) {
  const payload = Buffer.from(JSON.stringify({
    uid: user.id, role: user.role, tv: Number(user.tokenVersion) || 0,
    exp: Date.now() + 30 * 86400_000,
  })).toString('base64url')
  const sig = createHmac('sha256', authSecret()).update(payload).digest('base64url')
  return `${payload}.${sig}`
}

function verifyToken(token) {
  try {
    const [payload, sig] = String(token || '').split('.')
    if (!payload || !sig) return null
    const expect = createHmac('sha256', authSecret()).update(payload).digest('base64url')
    if (sig.length !== expect.length || !timingSafeEqual(Buffer.from(sig), Buffer.from(expect))) return null
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
    if (!data?.exp || data.exp < Date.now()) return null
    return data
  } catch {
    return null
  }
}

function authAccount(req) {
  const h = String(req.headers.authorization || '')
  if (!h.startsWith('Bearer ')) return null
  const data = verifyToken(h.slice(7).trim())
  if (!data) return null
  const u = loadUsers().users.find((x) => x.id === data.uid)
  if (!u) return null
  if ((data.tv ?? 0) !== (Number(u.tokenVersion) || 0)) return null
  return u
}

function requireAdmin(req, res) {
  const u = authAccount(req)
  if (!u || u.role !== 'admin') {
    send(res, 403, { ok: false, error: '需要管理员账号' })
    return null
  }
  return u
}

const SERVICE_KEY = () => join(dataDir(), 'service-key.json')
let cachedServiceKey = ''
function serviceKey() {
  if (cachedServiceKey) return cachedServiceKey
  const saved = readJson(SERVICE_KEY(), null)
  if (saved && saved.key) return (cachedServiceKey = saved.key)
  const k = randomBytes(24).toString('hex')
  writeJson(SERVICE_KEY(), { key: k })
  return (cachedServiceKey = k)
}

function serviceAuth(req) {
  try {
    const h = String(req.headers['x-service-key'] || '')
    const k = serviceKey()
    return h.length === k.length && timingSafeEqual(Buffer.from(h), Buffer.from(k))
  } catch {
    return false
  }
}

function ensureAdmin() {
  const data = loadUsers()
  if (data.users.some((u) => u.role === 'admin')) return
  const username = process.env.TURTLE_ADMIN_USER || 'admin'
  const password = process.env.TURTLE_ADMIN_PASSWORD || randomBytes(6).toString('base64url')
  const { salt, hash } = hashPassword(password)
  data.users.push({
    id: 'u-' + randomUUID().slice(0, 8), username, nickname: username, role: 'admin', salt, hash,
    tokenVersion: 0, dailyStreak: 0, lastDaily: '',
    createdAt: Date.now(), games: 0, solved: 0, best: 0, history: [],
  })
  saveUsers(data)
  if (!process.env.TURTLE_ADMIN_PASSWORD) {
    writeJson(join(dataDir(), 'admin-initial.json'), { username, password, at: Date.now() })
    console.log(`[admin] 初始管理员已创建：${username} / ${password}（也写进了 admin-initial.json）`)
  }
}

function recordAccountGame(accountId, rec) {
  if (!accountId) return
  const data = loadUsers()
  const u = data.users.find((x) => x.id === accountId)
  if (!u) return
  u.games = (u.games || 0) + 1
  if (rec.completeness >= 0.85) u.solved = (u.solved || 0) + 1
  if (Number(rec.score) > (u.best || 0)) u.best = Number(rec.score)
  if (rec.daily && u.lastDaily !== rec.daily) {
    let yesterday = ''
    try {
      const d = new Date(rec.daily + 'T00:00:00')
      d.setDate(d.getDate() - 1)
      yesterday = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    } catch {}
    u.dailyStreak = u.lastDaily === yesterday ? (Number(u.dailyStreak) || 0) + 1 : 1
    u.lastDaily = rec.daily
  }
  u.history = [...(u.history || []), {
    title: rec.title, score: rec.score, rank: rec.rank, asked: rec.asked,
    seconds: rec.seconds, daily: rec.daily || '', at: Date.now(),
  }].slice(-50)
  saveUsers(data)
}

function userOf(req, body) {
  const acc = authAccount(req)
  if (acc) return `acc:${acc.id}`
  const id = String(body?.userId || req.headers['x-user-id'] || '').trim()
  if (!id || id.length > 64) throw new Error('缺 userId')
  return id
}

function apiKey() {
  if (process.env.DEEPSEEK_KEY) return process.env.DEEPSEEK_KEY.trim()
  try {
    return readFileSync(KEY_FILE, 'utf8').trim()
  } catch {
    return ''
  }
}

async function chat(system, prompt, temperature = 0.2, maxTokens = 300) {
  const key = apiKey()
  if (!key) throw new Error('没有 DeepSeek key，判题/提示不可用')
  const r = await fetch('https://api.deepseek.com/chat/completions', {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'deepseek-chat',
      messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }],
      temperature,
      max_tokens: maxTokens,
    }),
  })
  if (!r.ok) throw new Error(`模型请求失败 HTTP ${r.status}`)
  const j = await r.json()
  return j.choices?.[0]?.message?.content?.trim() ?? ''
}

// ---------- 判题 ----------

const JUDGE_SYSTEM = `你是海龟汤游戏的主持人，只负责判断，不负责解释。

这局的类型：{soup}·{style}
汤面：{face}
汤底（只有你知道，绝对不能说出来）：{truth}

玩家会问一个是否问题、给一个猜测，或者问这局属于哪一类。
你只输出下面五个词里的一个，不要标点、不要解释、不要括号、不要别的字：
是
不是
无关
接近了
猜对了

判断标准：
- 玩家的问题答案是「对」→ 是
- 答案是「不对」→ 不是
- 问题和这个案子无关、或者问的是汤面里已经写明的 → 无关
- 玩家的猜测方向对但不完整 → 接近了
- 玩家的猜测基本说出了汤底的关键 → 猜对了
- 拿不准时按「不是」或「无关」，不要给「猜对了」

【圈内黑话】
- 汤面：谜面。汤底：答案。喝汤：玩这个。
- 清汤（白汤）：没有死亡、血腥，结局温和。
- 红汤：涉及死亡、血腥、暴力。
- 黑汤：比红汤更暗，涉及灵异、超自然、变态、伦理禁忌。
- 本格：现实逻辑，没有超自然。变格：有灵异、超自然、异常心理或不现实设定。
- 玩家问「这是红汤吗」「是变格吗」，按上面定义和「这局的类型」照实回答。
- 注意类型可以叠加：红汤可能是本格，也可能是变格。`

function parseVerdict(text) {
  const s = (text || '').replace(/[\s\n]/g, '')
  if (s.includes('猜对')) return 'guess'
  if (s.includes('接近')) return 'near'
  if (s.includes('无关') || s.includes('没关系')) return 'irrelevant'
  const head = s.slice(0, 6)
  if (head.includes('不是')) return 'no'
  if (head.includes('是')) return 'yes'
  return 'unknown'
}

async function judge(game, text) {
  const sys = JUDGE_SYSTEM
    .replace('{soup}', game.soup).replace('{style}', game.style)
    .replace('{face}', game.face).replace('{truth}', game.truth)
  return parseVerdict(await chat(sys, text, 0.1, 20))
}

const EXTRA_HINT_SYSTEM = `你在主持海龟汤。
汤面：{face}
真正的汤底：{truth}

玩家要一句提示。要求：不超过 25 字，指向汤底的关键方向，但绝对不能说出答案本身。
只输出这一句提示，不要引号，不要解释。`

// ---------- 业务 ----------

function drawPuzzle(body) {
  let pool = activeBank()
  if (body.title) {
    const hit = findByKey(pool, String(body.title))
    if (!hit) throw new Error(`没找到这道题：${body.title}`)
    return hit.puzzle
  }
  const soup = String(body.soup || '').trim()
  const style = String(body.style || '').trim()
  const min = Number(body.minDifficulty) || 1
  const max = Number(body.maxDifficulty) || 5
  pool = pool.filter((p) => p.difficulty >= min && p.difficulty <= max)
  if (soup) pool = pool.filter((p) => p.soup === soup)
  if (style) pool = pool.filter((p) => p.style === style)
  if (!pool.length) throw new Error('没有符合这些条件的题目，放宽松一点')
  if (body.avoidTitle) {
    const rest = pool.filter((p) => p.title !== body.avoidTitle)
    if (rest.length) pool = rest
  }
  return weightedPick(pool)
}

function gameView(g) {
  return {
    title: g.title, kind: `${g.soup}·${g.style}`, difficulty: g.difficulty,
    face: g.face, budget: g.budget, hintsAllowed: g.hintsAllowed,
    budgetLeft: g.budget > 0 ? Math.max(0, g.budget - g.asked) : null,
    hintsLeft: g.hintsAllowed > 0 ? Math.max(0, g.hintsAllowed - g.hintsUsed) : null,
    questionsUnlimited: g.budget <= 0,
    hintsUnlimited: g.hintsAllowed <= 0,
    paused: !!g.paused,
    asked: g.asked,
  }
}

function finishScore(g, completeness) {
  const seconds = Math.round((Date.now() - g.started) / 1000)
  const { score, rank } = scoreOf({
    stars: g.difficulty,
    completeness,
    asked: g.asked,
    budget: g.budget,
    hintsUsed: g.hintsUsed,
    hintsAllowed: g.hintsAllowed,
    seconds,
    unlimitedQuestions: g.budget <= 0,
    unlimitedHints: g.hintsAllowed <= 0,
  })
  const file = join(dataDir(), 'stats.json')
  const saved = readJson(file, { played: 0, solved: 0, recent: [] })
  saved.played = (Number(saved.played) || 0) + 1
  if (completeness >= 0.85) saved.solved = (Number(saved.solved) || 0) + 1
  saved.recent = [...(saved.recent ?? []), {
    title: g.title, solved: completeness >= 0.85, asked: g.asked,
    budget: Number(g.budget) || 0,
    seconds,
    difficulty: g.difficulty, score, rank, at: Date.now(),
  }].slice(-200)
  writeJson(file, saved)
  recordAccountGame(g.accountId, {
    title: g.title, score, rank, asked: g.asked, seconds, completeness, daily: g.daily || '',
  })
  return { score, rank }
}

// ---------- HTTP ----------

const hits = new Map()
function rateLimit(key, limit = 120, windowMs = 60_000) {
  if (hits.size > 5000) hits.clear()
  const now = Date.now()
  const rec = hits.get(key) ?? []
  const fresh = rec.filter((t) => now - t < windowMs)
  if (fresh.length >= limit) return false
  fresh.push(now)
  hits.set(key, fresh)
  return true
}

const authHits = new Map()
function authRate(key, limit, windowMs) {
  if (authHits.size > 5000) authHits.clear()
  const now = Date.now()
  const rec = authHits.get(key) ?? []
  const fresh = rec.filter((t) => now - t < windowMs)
  if (fresh.length >= limit) return false
  fresh.push(now)
  authHits.set(key, fresh)
  return true
}

/** 云隧道转发时真实访问者在 CF-Connecting-IP / X-Forwarded-For；直连时忽略伪造头。 */
function clientIp(req) {
  const remote = req.socket.remoteAddress ?? '?'
  const local = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1'
  if (local) {
    const cf = req.headers['cf-connecting-ip']
    if (typeof cf === 'string' && /^[0-9a-fA-F:.]{2,45}$/.test(cf)) return 'cf:' + cf
    const xff = req.headers['x-forwarded-for']
    if (typeof xff === 'string') {
      const first = xff.split(',')[0].trim()
      if (/^[0-9a-fA-F:.]{2,45}$/.test(first)) return 'xff:' + first
    }
  }
  return remote
}

// 每天给模型调用（判题/现编提示）设一个软上限，防止公网被人刷额度。
const ASK_DAILY_IP = Number(process.env.TURTLE_ASK_DAILY_IP || 150)
const ASK_DAILY_ACCOUNT = Number(process.env.TURTLE_ASK_DAILY_ACCOUNT || 300)
const ASK_DAILY_TOTAL = Number(process.env.TURTLE_ASK_DAILY_TOTAL || 3000)
const modelCalls = { day: '', total: 0, byIp: {}, byAcc: {} }
function localDay() {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
function modelCallQuota(ip, accountId) {
  const day = localDay()
  if (modelCalls.day !== day) {
    modelCalls.day = day
    modelCalls.total = 0
    modelCalls.byIp = {}
    modelCalls.byAcc = {}
  }
  if (modelCalls.total >= ASK_DAILY_TOTAL) return { ok: false, error: '今天的提问额度用完了，明天再来' }
  if ((modelCalls.byIp[ip] || 0) >= ASK_DAILY_IP) return { ok: false, error: '这个网络今天的提问额度用完了，明天再来' }
  if (accountId && (modelCalls.byAcc[accountId] || 0) >= ASK_DAILY_ACCOUNT) {
    return { ok: false, error: '这个账号今天的提问额度用完了，明天再来' }
  }
  return {
    ok: true,
    commit() {
      modelCalls.total += 1
      modelCalls.byIp[ip] = (modelCalls.byIp[ip] || 0) + 1
      if (accountId) modelCalls.byAcc[accountId] = (modelCalls.byAcc[accountId] || 0) + 1
    },
  }
}

function send(res, code, body) {
  const payload = JSON.stringify(body)
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type, x-user-id, x-engine-token',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
  })
  res.end(payload)
}

function sendPng(res, buffer) {
  res.writeHead(200, {
    'content-type': 'image/png',
    'content-length': buffer.length,
    'access-control-allow-origin': '*',
  })
  res.end(buffer)
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = ''
    req.on('data', (c) => {
      raw += c
      if (raw.length > 200_000) {
        reject(new Error('请求体太大'))
        req.destroy()
      }
    })
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {})
      } catch {
        reject(new Error('JSON 解析失败'))
      }
    })
    req.on('error', reject)
  })
}

ensureAdmin()
serviceKey()

const server = createServer(async (req, res) => {
  if (req.method === 'OPTIONS') return send(res, 204, {})
  const url = new URL(req.url ?? '/', 'http://x')
  const ip = clientIp(req)
  try {
    if (!rateLimit(ip)) return send(res, 429, { ok: false, error: '太频繁了，歇一会' })

    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      const html = readFileSync(new URL('./public/index.html', import.meta.url), 'utf8')
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'x-frame-options': 'DENY',
        'referrer-policy': 'no-referrer',
      })
      return res.end(html)
    }

    if (req.method === 'GET' && url.pathname.startsWith('/assets/')) {
      const name = url.pathname.slice('/assets/'.length)
      if (!/^[A-Za-z0-9._-]+$/.test(name)) return send(res, 404, { ok: false, error: 'not found' })
      const file = new URL(`./public/assets/${name}`, import.meta.url)
      if (!existsSync(file)) return send(res, 404, { ok: false, error: 'not found' })
      const type = name.endsWith('.png') ? 'image/png'
        : name.endsWith('.svg') ? 'image/svg+xml'
          : name.endsWith('.jpg') || name.endsWith('.jpeg') ? 'image/jpeg'
            : 'application/octet-stream'
      const buf = readFileSync(file)
      res.writeHead(200, { 'content-type': type, 'content-length': buf.length, 'cache-control': 'max-age=3600' })
      return res.end(buf)
    }

    if (req.method === 'GET' && url.pathname === '/health') {
      return send(res, 200, { ok: true, bank: activeBank().length, model: !!apiKey() })
    }

    if (req.method === 'GET' && url.pathname === '/manifest.webmanifest') {
      const buf = readFileSync(new URL('./public/manifest.webmanifest', import.meta.url))
      res.writeHead(200, { 'content-type': 'application/manifest+json; charset=utf-8', 'content-length': buf.length })
      return res.end(buf)
    }
    if (req.method === 'GET' && url.pathname === '/sw.js') {
      const buf = readFileSync(new URL('./public/sw.js', import.meta.url))
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'content-length': buf.length, 'service-worker-allowed': '/' })
      return res.end(buf)
    }
    if (req.method === 'GET' && url.pathname === '/bank') {
      const bank = activeBank()
      const byKind = {}
      let sum = 0
      for (const p of bank) {
        const k = `${p.soup}·${p.style}`
        byKind[k] = (byKind[k] ?? 0) + 1
        sum += p.difficulty
      }
      return send(res, 200, {
        ok: true, total: bank.length, byKind,
        averageDifficulty: bank.length ? sum / bank.length : 0,
        lowRated: bank.filter(needsReview).map((p) => p.title),
      })
    }
    if (req.method === 'GET' && url.pathname === '/list') {
      const page = Math.max(1, Number(url.searchParams.get('page') || 1))
      const per = 12
      const q = String(url.searchParams.get('q') || '').trim()
      const soup = String(url.searchParams.get('soup') || '').trim()
      const style = String(url.searchParams.get('style') || '').trim()
      let bank = activeBank()
      if (q) bank = bank.filter((p) => p.title.includes(q) || String(p.face || '').includes(q) || String(p.author || '').includes(q))
      if (soup) bank = bank.filter((p) => p.soup === soup)
      if (style) bank = bank.filter((p) => p.style === style)
      const rows = bank.slice((page - 1) * per, page * per).map((p, i) => ({
        index: (page - 1) * per + i + 1, title: p.title, stars: p.difficulty,
        kind: `${p.soup}·${p.style}`, author: p.author ?? '',
        rating: qualityOf(p).count > 3 ? Number(qualityOf(p).average.toFixed(1)) : null,
      }))
      return send(res, 200, { ok: true, page, pages: Math.max(1, Math.ceil(bank.length / per)), total: bank.length, rows })
    }

    if (req.method === 'GET' && url.pathname === '/auth/me') {
      const u = authAccount(req)
      if (!u) return send(res, 401, { ok: false, error: '未登录' })
      return send(res, 200, {
        ok: true, user: publicUser(u),
        history: (u.history || []).slice().reverse(),
      })
    }

    if (req.method === 'GET' && url.pathname === '/leaderboard') {
      const rows = loadUsers().users
        .filter((u) => (u.games || 0) > 0)
        .sort((a, b) => (Number(b.best) || 0) - (Number(a.best) || 0))
        .slice(0, 20)
        .map((u, i) => ({
          rank: i + 1, nickname: u.nickname || u.username,
          best: Number(u.best) || 0, games: u.games || 0, solved: u.solved || 0,
        }))
      return send(res, 200, { ok: true, rows })
    }

    if (req.method === 'GET' && url.pathname === '/admin/pending') {
      if (!requireAdmin(req, res)) return
      const pending = loadPending()
      return send(res, 200, {
        ok: true,
        items: pending.items.map((it) => ({
          id: it.id, title: it.puzzle.title, submitter: it.submitter, note: it.note, at: it.at,
          soup: it.puzzle.soup, style: it.puzzle.style, difficulty: it.puzzle.difficulty,
          face: it.puzzle.face, truth: it.puzzle.truth, hints: it.puzzle.hints || [],
        })),
      })
    }

    if (req.method === 'GET' && url.pathname === '/admin/users') {
      if (!requireAdmin(req, res)) return
      const users = loadUsers().users.map(publicUser)
      return send(res, 200, { ok: true, users })
    }

    if (req.method !== 'POST') return send(res, 404, { ok: false, error: 'not found' })
    const body = await readBody(req)

    if (url.pathname.startsWith('/auth/')) {
      const allowed = url.pathname === '/auth/register'
        ? authRate(`reg|${ip}`, 5, 3600_000)
        : authRate(`auth|${ip}`, 30, 10 * 60_000)
      if (!allowed) return send(res, 429, { ok: false, error: '尝试太频繁，过一会再来' })
    }

    if (url.pathname === '/ask' || url.pathname === '/hint') {
      const quota = modelCallQuota(ip, authAccount(req)?.id || '')
      if (!quota.ok) return send(res, 429, { ok: false, error: quota.error })
      quota.commit()
    }

    if (url.pathname === '/auth/register') {
      const username = String(body.username || '').trim()
      const password = String(body.password || '')
      if (!/^[\w\u4e00-\u9fa5-]{2,20}$/.test(username)) return send(res, 400, { ok: false, error: '用户名 2-20 位，字母数字中文下划线' })
      if (password.length < 6 || password.length > 64) return send(res, 400, { ok: false, error: '密码至少 6 位' })
      const data = loadUsers()
      if (data.users.some((u) => u.username.toLowerCase() === username.toLowerCase())) {
        return send(res, 409, { ok: false, error: '用户名已存在' })
      }
      const { salt, hash } = hashPassword(password)
      const rec = newRecoveryCode()
      const user = {
        id: 'u-' + randomUUID().slice(0, 8), username, nickname: username, role: 'user',
        salt, hash, recoverySalt: rec.salt, recoveryHash: rec.hash,
        createdAt: Date.now(), games: 0, solved: 0, best: 0, history: [],
      }
      data.users.push(user)
      saveUsers(data)
      return send(res, 200, {
        ok: true, token: signToken(user), user: publicUser(user), recoveryCode: rec.code,
      })
    }

    if (url.pathname === '/auth/login') {
      const username = String(body.username || '').trim()
      const password = String(body.password || '')
      const data = loadUsers()
      const user = data.users.find((u) => u.username.toLowerCase() === username.toLowerCase())
      if (!user || !checkPassword(user, password)) return send(res, 401, { ok: false, error: '用户名或密码不对' })
      user.lastLogin = Date.now()
      saveUsers(data)
      return send(res, 200, { ok: true, token: signToken(user), user: publicUser(user) })
    }

    if (url.pathname === '/auth/logout') return send(res, 200, { ok: true })

    if (url.pathname === '/auth/delete') {
      const u = authAccount(req)
      if (!u) return send(res, 401, { ok: false, error: '未登录' })
      if (!checkPassword(u, String(body.password || ''))) return send(res, 400, { ok: false, error: '密码不对' })
      const data = loadUsers()
      if (u.role === 'admin' && data.users.filter((x) => x.role === 'admin').length <= 1) {
        return send(res, 400, { ok: false, error: '至少保留一个管理员账号' })
      }
      data.users = data.users.filter((x) => x.id !== u.id)
      saveUsers(data)
      const all = loadSessions()
      delete all[`acc:${u.id}`]
      saveSessions(all)
      return send(res, 200, { ok: true, message: '账号已注销' })
    }

    if (url.pathname === '/auth/nickname') {
      const u = authAccount(req)
      if (!u) return send(res, 401, { ok: false, error: '未登录' })
      const nickname = String(body.nickname || '').trim()
      if (!nickname || nickname.length > 20) return send(res, 400, { ok: false, error: '昵称 1-20 个字' })
      const data = loadUsers()
      const user = data.users.find((x) => x.id === u.id)
      if (!user) return send(res, 404, { ok: false, error: '没这个用户' })
      user.nickname = nickname
      saveUsers(data)
      return send(res, 200, { ok: true, user: publicUser(user) })
    }

    if (url.pathname === '/auth/password') {
      const u = authAccount(req)
      if (!u) return send(res, 401, { ok: false, error: '未登录' })
      const oldPassword = String(body.oldPassword || '')
      const newPassword = String(body.newPassword || '')
      if (!checkPassword(u, oldPassword)) return send(res, 400, { ok: false, error: '原密码不对' })
      if (newPassword.length < 6 || newPassword.length > 64) return send(res, 400, { ok: false, error: '新密码至少 6 位' })
      const data = loadUsers()
      const user = data.users.find((x) => x.id === u.id)
      if (!user) return send(res, 404, { ok: false, error: '没这个用户' })
      Object.assign(user, hashPassword(newPassword))
      user.tokenVersion = (Number(user.tokenVersion) || 0) + 1
      saveUsers(data)
      if (user.role === 'admin') {
        try { unlinkSync(join(dataDir(), 'admin-initial.json')) } catch {}
      }
      return send(res, 200, { ok: true, message: '密码已修改', token: signToken(user), user: publicUser(user) })
    }

    if (url.pathname === '/auth/reset') {
      const username = String(body.username || '').trim()
      const code = normalizeRecovery(body.recoveryCode)
      const newPassword = String(body.newPassword || '')
      if (!username || !code) return send(res, 400, { ok: false, error: '要填用户名和恢复码' })
      if (newPassword.length < 6 || newPassword.length > 64) return send(res, 400, { ok: false, error: '新密码至少 6 位' })
      const data = loadUsers()
      const user = data.users.find((x) => x.username.toLowerCase() === username.toLowerCase())
      if (!user || !user.recoveryHash || !checkPassword({ salt: user.recoverySalt, hash: user.recoveryHash }, code)) {
        return send(res, 400, { ok: false, error: '用户名或恢复码不对' })
      }
      Object.assign(user, hashPassword(newPassword))
      user.tokenVersion = (Number(user.tokenVersion) || 0) + 1
      const rec = newRecoveryCode()
      user.recoverySalt = rec.salt
      user.recoveryHash = rec.hash
      saveUsers(data)
      return send(res, 200, {
        ok: true, token: signToken(user), user: publicUser(user), recoveryCode: rec.code,
      })
    }

    if (url.pathname === '/auth/recovery') {
      const u = authAccount(req)
      if (!u) return send(res, 401, { ok: false, error: '未登录' })
      const data = loadUsers()
      const user = data.users.find((x) => x.id === u.id)
      if (!user) return send(res, 404, { ok: false, error: '没这个用户' })
      const rec = newRecoveryCode()
      user.recoverySalt = rec.salt
      user.recoveryHash = rec.hash
      saveUsers(data)
      return send(res, 200, { ok: true, recoveryCode: rec.code })
    }

    if (url.pathname === '/auth/bindcode') {
      const u = authAccount(req)
      if (!u) return send(res, 401, { ok: false, error: '未登录' })
      if (u.qq) return send(res, 400, { ok: false, error: '这个账号已经绑定 QQ 了，先解绑' })
      const data = loadUsers()
      const user = data.users.find((x) => x.id === u.id)
      if (!user) return send(res, 404, { ok: false, error: '没这个用户' })
      const code = String(randomInt(0, 1_000_000)).padStart(6, '0')
      user.bindCode = code
      user.bindExpires = Date.now() + 10 * 60_000
      saveUsers(data)
      return send(res, 200, { ok: true, code, expiresIn: 600 })
    }

    if (url.pathname === '/auth/unbind-qq') {
      const u = authAccount(req)
      if (!u) return send(res, 401, { ok: false, error: '未登录' })
      const data = loadUsers()
      const user = data.users.find((x) => x.id === u.id)
      if (user) {
        delete user.qq
        delete user.bindCode
        delete user.bindExpires
        saveUsers(data)
      }
      return send(res, 200, { ok: true, message: '已解绑 QQ' })
    }

    if (url.pathname === '/qq/bind' || url.pathname === '/qq/status' || url.pathname === '/qq/unbind' || url.pathname === '/qq/record') {
      if (!serviceAuth(req)) return send(res, 403, { ok: false, error: '服务令牌不对' })
      const qq = String(body.qq || '').replace(/[^0-9]/g, '')
      if (!/^[0-9]{5,15}$/.test(qq)) return send(res, 400, { ok: false, error: 'QQ 号不对' })

      if (url.pathname === '/qq/bind') {
        const code = String(body.code || '').replace(/\D/g, '')
        if (!/^[0-9]{6}$/.test(code)) return send(res, 400, { ok: false, error: '绑定码要 6 位数字' })
        const data = loadUsers()
        const holder = data.users.find((x) => x.qq === qq)
        if (holder) return send(res, 200, { ok: true, bound: true, already: true, user: publicUser(holder) })
        const user = data.users.find((x) => x.bindCode === code && Number(x.bindExpires) > Date.now())
        if (!user) return send(res, 400, { ok: false, error: '绑定码不对或已过期' })
        if (user.qq && user.qq !== qq) return send(res, 409, { ok: false, error: '这个账号已经绑定了别的 QQ，请先在网页解绑' })
        user.qq = qq
        delete user.bindCode
        delete user.bindExpires
        saveUsers(data)
        return send(res, 200, { ok: true, bound: true, user: publicUser(user) })
      }

      if (url.pathname === '/qq/unbind') {
        const data = loadUsers()
        const user = data.users.find((x) => x.qq === qq)
        if (!user) return send(res, 200, { ok: true, unbound: false, message: '这个 QQ 还没有绑定账号' })
        delete user.qq
        saveUsers(data)
        return send(res, 200, { ok: true, unbound: true, username: user.username, message: '已解绑' })
      }

      const data = loadUsers()
      const user = data.users.find((x) => x.qq === qq)
      if (url.pathname === '/qq/status') {
        if (!user) return send(res, 200, { ok: true, bound: false })
        return send(res, 200, {
          ok: true, bound: true, user: publicUser(user),
          history: (user.history || []).slice(-10).reverse(),
        })
      }

      if (!user) return send(res, 200, { ok: true, bound: false, recorded: false })
      recordAccountGame(user.id, {
        title: String(body.title || '').slice(0, 60),
        score: Number(body.score) || 0,
        rank: String(body.rank || '').slice(0, 20),
        asked: Number(body.asked) || 0,
        seconds: Number(body.seconds) || 0,
        completeness: Number(body.completeness) || 0.5,
        daily: String(body.daily || ''),
      })
      const updated = loadUsers().users.find((x) => x.id === user.id)
      return send(res, 200, { ok: true, bound: true, recorded: true, user: publicUser(updated || user) })
    }

    if (url.pathname === '/draw') {
      const userId = userOf(req, body)
      const p = drawPuzzle(body)
      const unlimitedQ = body.unlimitedQuestions === true
      const unlimitedH = body.unlimitedHints === true
      const g = {
        title: p.title, soup: p.soup, style: p.style, difficulty: p.difficulty,
        face: p.face, truth: p.truth, hints: p.hints ?? [],
        hintsUsed: 0, asked: 0, started: Date.now(), paused: false,
        budget: unlimitedQ ? 0 : budgetOf(p.difficulty, { baseQuestions: 10, perStarQuestions: 6 }),
        hintsAllowed: unlimitedH ? 0 : hintsAllowedFor(p.difficulty),
      }
      const account = authAccount(req)
      if (account) g.accountId = account.id
      const all = loadSessions()
      all[userId] = g
      saveSessions(all)
      return send(res, 200, { ok: true, game: gameView(g) })
    }

    if (url.pathname === '/daily') {
      const userId = userOf(req, body)
      const bank = activeBank()
      if (!bank.length) return send(res, 409, { ok: false, error: '题库空着' })
      const now = new Date()
      const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
      let h = 0
      for (const ch of day) h = (h * 31 + ch.charCodeAt(0)) >>> 0
      const p = bank[h % bank.length]
      const g = {
        title: p.title, soup: p.soup, style: p.style, difficulty: p.difficulty,
        face: p.face, truth: p.truth, hints: p.hints ?? [],
        hintsUsed: 0, asked: 0, started: Date.now(), paused: false, daily: day,
        budget: budgetOf(p.difficulty, { baseQuestions: 10, perStarQuestions: 6 }),
        hintsAllowed: hintsAllowedFor(p.difficulty),
      }
      const account = authAccount(req)
      if (account) g.accountId = account.id
      const all = loadSessions()
      all[userId] = g
      saveSessions(all)
      return send(res, 200, { ok: true, daily: day, game: gameView(g) })
    }

    if (url.pathname === '/ask') {
      const userId = userOf(req, body)
      const all = loadSessions()
      const g = all[userId]
      if (!g) return send(res, 409, { ok: false, error: '现在没有进行中的局' })
      if (g.paused) return send(res, 409, { ok: false, error: '这局暂停中，先继续' })
      const text = String(body.text || '').trim()
      if (!text || text.length > 200) return send(res, 400, { ok: false, error: '问题太短或太长' })
      if (Date.now() - (g.lastAsk || 0) < 800) return send(res, 429, { ok: false, error: '慢点，一个一个来' })
      g.lastAsk = Date.now()
      g.asked += 1
      const verdict = await judge(g, text)
      if (verdict === 'guess') {
        const { score, rank } = finishScore(g, 1)
        const truth = g.truth
        delete all[userId]
        saveSessions(all)
        return send(res, 200, {
          ok: true, verdict, score, rank, truth,
          asked: g.asked, seconds: Math.round((Date.now() - g.started) / 1000),
        })
      }
      if (g.budget > 0 && g.asked >= g.budget) {
        const { score, rank } = finishScore(g, 0.5)
        const truth = g.truth
        delete all[userId]
        saveSessions(all)
        return send(res, 200, {
          ok: true, verdict, exhausted: true, score, rank, truth,
          asked: g.asked, seconds: Math.round((Date.now() - g.started) / 1000),
        })
      }
      saveSessions(all)
      return send(res, 200, { ok: true, verdict, ...gameView(g) })
    }

    if (url.pathname === '/hint') {
      const userId = userOf(req, body)
      const all = loadSessions()
      const g = all[userId]
      if (!g) return send(res, 409, { ok: false, error: '现在没有进行中的局' })
      const allowed = Number(g.hintsAllowed) || 0
      const used = Number(g.hintsUsed) || 0
      if (allowed > 0 && used >= allowed) return send(res, 409, { ok: false, error: `提示次数用完了（这题 ${allowed} 次）` })
      let hint = (g.hints ?? [])[used]
      if (!hint) {
        const sys = EXTRA_HINT_SYSTEM.replace('{face}', g.face).replace('{truth}', g.truth)
        hint = (await chat(sys, '给一句提示', 0.5, 80)).replace(/^["“]|["”]$/g, '').slice(0, 80)
          || '再想想汤面里最反常的地方。'
      }
      g.hintsUsed = used + 1
      saveSessions(all)
      return send(res, 200, { ok: true, hint, used: g.hintsUsed, allowed: allowed || null })
    }

    if (url.pathname === '/pause' || url.pathname === '/resume') {
      const userId = userOf(req, body)
      const all = loadSessions()
      const g = all[userId]
      if (!g) return send(res, 409, { ok: false, error: '现在没有进行中的局' })
      g.paused = url.pathname === '/pause'
      saveSessions(all)
      return send(res, 200, { ok: true, paused: g.paused, ...gameView(g) })
    }

    if (url.pathname === '/end') {
      const userId = userOf(req, body)
      const all = loadSessions()
      const g = all[userId]
      if (!g) return send(res, 409, { ok: false, error: '现在没有进行中的局' })
      const reveal = body.reveal === true
      const out = { ok: true, title: g.title, revealed: reveal }
      if (reveal) {
        const { score, rank } = finishScore(g, 0.5)
        out.score = score
        out.rank = rank
        out.truth = g.truth
      }
      out.asked = g.asked
      out.seconds = Math.round((Date.now() - g.started) / 1000)
      delete all[userId]
      saveSessions(all)
      return send(res, 200, out)
    }

    if (url.pathname === '/rate') {
      const userId = userOf(req, body)
      const bank = loadBank()
      const hit = findByKey(bank.puzzles.filter((p) => !p.deleted), body.key)
      if (!hit) return send(res, 404, { ok: false, error: '没找到这道题' })
      const target = hit.puzzle
      const ledger = loadLedger()
      const perTitle = ledger[target.title] ?? {}
      const prev = perTitle[userId]
      if (prev) {
        return send(res, 200, {
          ok: true, duplicate: true, title: target.title,
          message: '你已经评过这道题了',
          ...(qualityOf(target).count > 3 ? { average: Number(qualityOf(target).average.toFixed(1)) } : {}),
          likes: qualityOf(target).likes, dislikes: qualityOf(target).dislikes,
        })
      }
      const score = body.score === undefined || body.score === null ? null : Math.round(clamp(1, 10, Number(body.score)))
      const vote = String(body.vote || 'none')
      if (score === null && (vote === 'none' || !vote)) return send(res, 400, { ok: false, error: '至少给个分数或赞踩' })
      if (score !== null) target.ratings = [...(Array.isArray(target.ratings) ? target.ratings : []), score].slice(-500)
      if (vote === 'like') target.likes = (Number(target.likes) || 0) + 1
      if (vote === 'dislike') target.dislikes = (Number(target.dislikes) || 0) + 1
      target.updated = Date.now()
      writeJson(join(dataDir(), 'bank.json'), bank)
      perTitle[userId] = { score, vote, at: Date.now() }
      ledger[target.title] = perTitle
      writeJson(LEDGER(), ledger)
      const q = qualityOf(target)
      return send(res, 200, {
        ok: true, title: target.title, count: q.count,
        ...(q.count > 3 ? { average: Number(q.average.toFixed(1)) } : {}),
        likes: q.likes, dislikes: q.dislikes, lowRated: needsReview(target),
      })
    }

    if (url.pathname === '/submit/status') {
      const id = String(body.id || '').trim()
      const title = String(body.title || '').trim()
      if (!id && !title) return send(res, 400, { ok: false, error: '给投稿编号或标题' })
      const subs = readJson(join(dataDir(), 'submissions.json'), { items: [] })
      const pending = readJson(join(dataDir(), 'pending.json'), { items: [] })
      const bank = activeBank()
      const list = (subs.items || []).filter((x) => (id && x.id === id) || (title && x.title === title)).slice(-10).reverse()
      const out = list.map((x) => {
        let status = x.status || 'pending'
        if (status === 'pending') {
          if (pending.items.some((p) => p.puzzle.title === x.title)) status = 'pending'
          else if (bank.some((p) => p.title === x.title)) status = 'approved'
          else status = 'rejected'
        }
        return { id: x.id, title: x.title, status, reason: x.reason || '', at: x.at || 0, updated: x.updated || 0 }
      })
      // 没在记录里但待审/题库里有的，也告诉它
      if (!out.length) {
        if (id && pending.items.some((p) => p.id === id)) {
          const p = pending.items.find((p) => p.id === id)
          out.push({ id: p.id, title: p.puzzle.title, status: 'pending', reason: '', at: p.at || 0, updated: p.at || 0 })
        }
      }
      return send(res, 200, { ok: true, count: out.length, items: out })
    }

    if (url.pathname === '/submit') {
      const userId = userOf(req, body)
      const out = submitPuzzle({
        title: body.title, soup: body.soup, style: body.style, difficulty: body.difficulty,
        face: body.face, truth: body.truth, hints: body.hints,
        submitter: body.submitter || userId,
        note: body.note || '网页投稿',
      })
      return send(res, 200, { ok: true, ...out })
    }

    if (url.pathname === '/admin/review') {
      if (!requireAdmin(req, res)) return
      const pending = loadPending()
      const key = String(body.id || '').trim()
      const idx = pending.items.findIndex((it) => it.id === key || it.puzzle.title === key)
      if (idx < 0) return send(res, 404, { ok: false, error: '待审里没有这条' })
      const item = pending.items[idx]
      if (body.action === 'approve') {
        const bank = loadBank()
        if (bank.puzzles.some((p) => p.title === item.puzzle.title)) {
          pending.items.splice(idx, 1)
          writeJson(pendingPath(), pending)
          markSubmission(item.puzzle.title, 'rejected', '题库里已有同名题目')
          return send(res, 409, { ok: false, error: '题库里已有同名题目，已从待审移除' })
        }
        bank.puzzles.push(item.puzzle)
        writeJson(join(dataDir(), 'bank.json'), bank)
        pending.items.splice(idx, 1)
        writeJson(pendingPath(), pending)
        markSubmission(item.puzzle.title, 'approved')
        return send(res, 200, { ok: true, done: `通过了《${item.puzzle.title}》，已入库。`, title: item.puzzle.title })
      }
      pending.items.splice(idx, 1)
      writeJson(pendingPath(), pending)
      markSubmission(item.puzzle.title, 'rejected', body.reason)
      return send(res, 200, { ok: true, done: `驳回了《${item.puzzle.title}》。`, title: item.puzzle.title })
    }

    if (url.pathname === '/admin/reset-password') {
      if (!requireAdmin(req, res)) return
      const username = String(body.username || '').trim()
      const data = loadUsers()
      const user = data.users.find((u) => u.username.toLowerCase() === username.toLowerCase())
      if (!user) return send(res, 404, { ok: false, error: '没这个用户' })
      const newPassword = String(body.newPassword || '') || randomBytes(6).toString('base64url')
      if (newPassword.length < 6 || newPassword.length > 64) return send(res, 400, { ok: false, error: '密码至少 6 位' })
      Object.assign(user, hashPassword(newPassword))
      user.tokenVersion = (Number(user.tokenVersion) || 0) + 1
      saveUsers(data)
      return send(res, 200, { ok: true, username: user.username, password: newPassword })
    }

    if (url.pathname === '/report') {
      const action = String(body.action || 'add')
      if (action === 'clear' && !requireAdmin(req, res)) return
      const out = reportPuzzle({
        action,
        key: body.key,
        reason: body.reason,
        by: body.by || (action === 'add' ? (authAccount(req)?.username || userOf(req, body)) : ''),
      })
      return send(res, 200, { ok: true, ...out })
    }

    if (url.pathname === '/calibrate') {
      if (!requireAdmin(req, res)) return
      const apply = body.action === 'run' || body.run === true
      const { changed, rows } = calibratePuzzles({ apply, minGames: Math.max(3, Number(body.minGames) || 5) })
      return send(res, 200, {
        ok: true, changed, count: rows.length,
        rows: rows.map((r) => ({ title: r.title, from: r.from, to: r.to, games: r.games, solveRate: r.solveRate, askedRatio: r.askedRatio })),
      })
    }

    if (url.pathname === '/card') {
      if (!authRate(`card|${ip}`, 30, 3600_000)) return send(res, 429, { ok: false, error: '生成卡片太频繁，歇一会' })
      const hit = activeBank().find((p) => p.title === String(body.title || '').trim())
      const file = makeCard({
        ...body,
        title: String(body.title || '').trim(),
        kind: body.kind || (hit ? `${hit.soup}·${hit.style}` : '海龟汤'),
        difficulty: Number(body.difficulty) || (hit ? hit.difficulty : 3),
      }, { pythonPath: process.env.TURTLE_PYTHON || '' })
      const buf = readFileSync(file)
      try { unlinkSync(file) } catch {}
      return sendPng(res, buf)
    }

    return send(res, 404, { ok: false, error: 'not found' })
  } catch (err) {
    return send(res, 400, { ok: false, error: err?.message ?? String(err) })
  }
})

server.listen(PORT, HOST, () => {
  console.log(`[engine] listening on http://${HOST}:${PORT} | bank=${activeBank().length} | model=${apiKey() ? 'ok' : '缺 key'}`)
})
