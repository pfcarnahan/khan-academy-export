#!/usr/bin/env node
// ka-export.mjs — back up a Khan Academy profile: public profile data, authored programs,
// discussion history, program comments, and (with sign-in) self-only data.
//
// No npm dependencies. Needs Node >= 22 (global fetch + WebSocket) and a Chromium-based browser.
// Usage: node ka-export.mjs [kaid] [options]   (see --help)

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const KA = 'https://www.khanacademy.org'
const sleep = ms => new Promise(r => setTimeout(r, ms))

const FEEDBACK_TYPES = ['REPLY', 'COMMENT', 'QUESTION', 'ANSWER', 'ALL_PROJECT_QUESTION', 'ALL_PROJECT_ANSWER', 'PROJECT_HELP_QUESTION', 'PROJECT_HELP_ANSWER']
const COMMENT_TYPES = ['COMMENT', 'QUESTION', 'PROJECT_HELP_QUESTION']
const HISTORY_LABELS = {
  REPLY: 'Program comments (replies on program discussion)',
  COMMENT: 'Tips & thanks (comments on videos/articles)',
  QUESTION: 'Questions on videos/articles',
  ANSWER: 'Answers on videos/articles',
  ALL_PROJECT_QUESTION: 'Project help/eval requests',
  ALL_PROJECT_ANSWER: 'Project help/eval answers',
}
const EXT = { pjs: 'js', ace_pjs: 'js', ace_sql: 'sql', webpage: 'html', ace_webpage: 'html', python: 'py' }

function usage(code = 0) {
  console.log(`Usage: node ka-export.mjs [kaid] [options]

  kaid               e.g. kaid_012345678901234567890123. Optional when you sign in;
                     defaults to the signed-in account's kaid.

Options:
  --out <dir>        output root (default: ./ka-export)
  --public-only      do not ask for sign-in; export only anonymous public data
  --no-comments      skip comments other people left on the programs
  --no-progress      skip course / unit / per-item learning progress
  --region <code>    Khan Academy region for the course list (default: US)
  --limit <n>        only process the first N programs (quick test)
  --browser <path>   path to a Chromium-based browser executable
  --port <n>         remote-debugging port for the export browser (default: 9333)
  --keep-profile     keep the temporary browser profile directory after exit
  --help             show this text

The tool launches a dedicated Chromium/Chrome window with a throw-away profile. If you are not
using --public-only it asks you to sign in in that window (it never reads cookies or types
credentials). Self-only data (email, badge inventory, progress) is exported only when the
signed-in account matches the target kaid.`)
  process.exit(code)
}

function parseArgs(argv) {
  const o = { out: './ka-export', publicOnly: false, comments: true, progress: true, region: 'US', limit: 0, port: 9333, keepProfileDir: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--help' || a === '-h') usage(0)
    else if (a === '--public-only') o.publicOnly = true
    else if (a === '--no-comments') o.comments = false
    else if (a === '--no-progress') o.progress = false
    else if (a === '--keep-profile') o.keepProfileDir = true
    else if (a === '--out') o.out = argv[++i]
    else if (a === '--region') o.region = argv[++i]
    else if (a === '--browser') o.browser = argv[++i]
    else if (a === '--port') o.port = Number(argv[++i])
    else if (a === '--limit') o.limit = Number(argv[++i])
    else if (a.startsWith('-')) { console.error('unknown option: ' + a); usage(1) }
    else if (!o.kaid) o.kaid = a
    else { console.error('unexpected argument: ' + a); usage(1) }
  }
  return o
}

// ------------------------------------------------------------------ browser / CDP

function findBrowser(explicit) {
  const cands = []
  if (explicit) cands.push(explicit)
  if (process.env.KA_EXPORT_BROWSER) cands.push(process.env.KA_EXPORT_BROWSER)
  if (process.platform === 'darwin') {
    for (const app of ['Chromium', 'Google Chrome', 'Google Chrome Canary', 'Brave Browser', 'Microsoft Edge']) {
      cands.push(`/Applications/${app}.app/Contents/MacOS/${app}`)
      cands.push(path.join(os.homedir(), `Applications/${app}.app/Contents/MacOS/${app}`))
    }
  } else if (process.platform === 'win32') {
    const pf = process.env['PROGRAMFILES'] || 'C:\\Program Files'
    const pf86 = process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)'
    for (const rel of ['Google\\Chrome\\Application\\chrome.exe', 'Chromium\\Application\\chrome.exe', 'Microsoft\\Edge\\Application\\msedge.exe', 'BraveSoftware\\Brave-Browser\\Application\\brave.exe']) {
      cands.push(path.join(pf, rel), path.join(pf86, rel))
    }
  } else {
    for (const name of ['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable', 'brave-browser', 'microsoft-edge']) {
      const r = spawnSync('which', [name], { encoding: 'utf8' })
      if (r.status === 0 && r.stdout.trim()) cands.push(r.stdout.trim())
    }
  }
  for (const c of cands) if (c && fs.existsSync(c)) return c
  return null
}

async function waitForCdp(port, tries = 60) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1500) })
      if (r.ok) return true
    } catch {}
    await sleep(500)
  }
  return false
}

async function openTab(port, url) {
  const created = await fetch(`http://127.0.0.1:${port}/json/new?${url}`, { method: 'PUT' }).then(r => r.json())
  const id = created.id
  let target = null
  for (let i = 0; i < 60; i++) {
    await sleep(500)
    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
    target = list.find(t => t.id === id)
    if (target && target.webSocketDebuggerUrl) break
  }
  if (!target?.webSocketDebuggerUrl) throw new Error('could not open a browser tab')
  const ws = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('CDP websocket failed')) })
  const pending = new Map()
  let n = 0
  ws.onmessage = e => {
    const m = JSON.parse(e.data)
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) }
  }
  ws.onclose = () => { for (const p of pending.values()) p({ error: 'closed' }) }
  const send = (method, params, timeoutMs = 120000) => new Promise((res) => {
    const k = ++n
    const timer = setTimeout(() => { pending.delete(k); res({ error: 'timeout' }) }, timeoutMs)
    pending.set(k, m => { clearTimeout(timer); res(m) })
    ws.send(JSON.stringify({ id: k, method, params }))
  })
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (r.error) throw new Error('CDP ' + r.error)
    if (r.result?.exceptionDetails) throw new Error('page error: ' + JSON.stringify(r.result.exceptionDetails).slice(0, 500))
    return r.result?.result?.value
  }
  const close = async () => { try { ws.close() } catch {}; try { await fetch(`http://127.0.0.1:${port}/json/close/${id}`) } catch {} }
  return { evaluate, close }
}

async function waitForSite(tab, tries = 60) {
  for (let i = 0; i < tries; i++) {
    const u = await tab.evaluate('location.href').catch(() => '')
    if (u && u.startsWith(KA)) return true
    await sleep(500)
  }
  return false
}

// ------------------------------------------------------------------ hash table

async function loadHashes() {
  const cacheDir = path.join(os.homedir(), '.cache', 'ka-export')
  const cacheFile = path.join(cacheDir, 'hashes.json')
  const urls = [
    'https://raw.githubusercontent.com/bhavjitChauhan/khan-api/safelist/hashes.json',
    'https://cdn.jsdelivr.net/gh/bhavjitChauhan/khan-api@safelist/hashes.json',
  ]
  for (const u of urls) {
    try {
      const r = await fetch(u, { signal: AbortSignal.timeout(8000) })
      if (!r.ok) continue
      const t = await r.text()
      const j = JSON.parse(t)
      if (j.getFullUserProfile) {
        try { fs.mkdirSync(cacheDir, { recursive: true }); fs.writeFileSync(cacheFile, t) } catch {}
        return { hashes: j, source: 'live safelist (' + new Date().toISOString().slice(0, 10) + ')' }
      }
    } catch {}
  }
  if (fs.existsSync(cacheFile)) {
    try { return { hashes: JSON.parse(fs.readFileSync(cacheFile, 'utf8')), source: 'cached safelist ' + cacheFile } } catch {}
  }
  const bundled = path.join(HERE, 'hashes.json')
  if (fs.existsSync(bundled)) return { hashes: JSON.parse(fs.readFileSync(bundled, 'utf8')), source: 'bundled safelist copy' }
  throw new Error('No hash table available. Check your network, or restore hashes.json beside this script.')
}

// ------------------------------------------------------------------ graphql client

const PAGE_HELPER = `(() => {
  window.__kaq = async (name, hash, vars) => {
    for (let a = 0; a < 3; a++) {
      try {
        const qs = new URLSearchParams({ lang: 'en', hash: String(hash), variables: JSON.stringify(vars || {}) });
        const res = await fetch('https://www.khanacademy.org/api/internal/graphql/' + name + '?' + qs, { credentials: 'include' });
        const t = await res.text();
        if (res.status === 200) return '200\\n' + t;
        if (res.status === 400 || res.status === 401 || res.status === 403) return res.status + '\\n' + t;
      } catch (e) {}
      await new Promise(r => setTimeout(r, 1500));
    }
    return '999\\n{}';
  };
  return 'ok';
})()`

function makeClient(tab, hashes) {
  let ready = false
  const call = async (name, vars) => {
    if (!(name in hashes)) return { status: 404, body: '{}', json: null }
    if (!ready) { await tab.evaluate(PAGE_HELPER); ready = true }
    const raw = await tab.evaluate(`window.__kaq(${JSON.stringify(name)}, ${JSON.stringify(hashes[name])}, ${JSON.stringify(vars || {})})`)
    if (typeof raw !== 'string') return { status: 0, body: '', json: null }
    const i = raw.indexOf('\n')
    const status = Number(raw.slice(0, i))
    const body = raw.slice(i + 1)
    let json = null
    try { json = JSON.parse(body) } catch {}
    return { status, body, json }
  }
  return { call, tab }
}

function gqlError(r) {
  if (r.status === 404) return 'query name not in hash table (safelist may have changed)'
  if (r.status !== 200) return `HTTP ${r.status} ${String(r.body || '').slice(0, 180)}`
  if (r.json?.errors) return 'GraphQL error: ' + JSON.stringify(r.json.errors).slice(0, 240)
  return null
}

// ------------------------------------------------------------------ fs helpers

const writeJSON = (file, obj) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(obj, null, 1)) }
const writeText = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text) }
const readJSON = file => JSON.parse(fs.readFileSync(file, 'utf8'))
const safeName = s => String(s).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 60) || 'p'
const today = () => new Date().toISOString().slice(0, 10)

async function pool(items, n, fn) {
  let idx = 0
  const workers = Array.from({ length: Math.max(1, Math.min(n, items.length)) }, async () => {
    while (idx < items.length) { const i = idx++; await fn(items[i], i) }
  })
  await Promise.all(workers)
}

// ------------------------------------------------------------------ steps

async function stepPublicBasics(ctx) {
  const { gql, kaid, dir, log } = ctx
  for (const [name, vars, file] of [
    ['getFullUserProfile', { kaid }, 'getFullUserProfile.json'],
    ['userStatisticsQuery', { kaid }, 'userStatisticsQuery.json'],
    ['getPublicBadgesForProfiles', { kaid }, 'getPublicBadgesForProfiles.json'],
    ['getProfileWidgetPrograms', { kaid }, 'getProfileWidgetPrograms.json'],
    ['avatarDataForProfile', { kaid }, 'avatarDataForProfile.json'],
  ]) {
    const r = await gql.call(name, vars)
    const err = gqlError(r)
    if (err) { log(`  [warn] ${name}: ${err}`); continue }
    writeText(path.join(dir, file), r.body)
  }
  try {
    const img = readJSON(path.join(dir, 'avatarDataForProfile.json')).data.user.avatar.imageSrc
    const svg = await gql.tab.evaluate(`(async () => { try { const r = await fetch('https://cdn.kastatic.org${img}'); return r.ok ? await r.text() : '' } catch (e) { return '' } })()`)
    if (svg) writeText(path.join(dir, 'avatar.svg'), svg)
  } catch {}
}

async function stepProgramsList(ctx) {
  const { gql, kaid, dir, log } = ctx
  const programs = []
  let cursor = null, pages = 0
  while (true) {
    const r = await gql.call('projectsAuthoredByUser', { kaid, pageInfo: { cursor, itemsPerPage: 100 } , sort: 'TOP' })
    const d = r.json?.data?.user?.programs
    if (!d) { log('  [warn] programs list: ' + (gqlError(r) || 'no data')); break }
    programs.push(...(d.programs || [])); pages++
    if (d.complete || !d.cursor || !(d.programs || []).length) break
    cursor = d.cursor
  }
  writeJSON(path.join(dir, 'programs/programs_list.json'), { kaid, count: programs.length, programs })
  log(`  programs: ${programs.length}`)
  return programs
}

async function stepProgramDetails(ctx, ids) {
  const { gql, dir, log } = ctx
  const todo = ids.filter(id => !fs.existsSync(path.join(dir, 'programs/json', id + '.json')))
  let done = 0
  await pool(todo, 4, async (id) => {
    const r = await gql.call('programQuery', { programId: id })
    const d = r.json?.data?.programById
    if (r.status !== 200 || !d) { log(`  [warn] program ${id}: ${gqlError(r) || 'no data'}`); return }
    writeJSON(path.join(dir, 'programs/json', id + '.json'), r.json)
    const rev = d.revision || {}
    const ext = EXT[rev.editorType] || 'txt'
    writeText(path.join(dir, 'programs/code', `${id}__${safeName(d.slug)}.${ext}`), rev.code || '')
    done++
    if (done % 50 === 0) log(`  program details: ${done}/${todo.length}`)
  })
  log(`  program details saved: ${done}${todo.length - done ? `, ${todo.length - done} skipped/failed` : ''}`)
}

async function stepFeedback(ctx) {
  const { gql, kaid, dir, log } = ctx
  const total = {}
  for (const type of FEEDBACK_TYPES) {
    const items = []
    let cursor = null
    while (true) {
      const vars = { kaid, feedbackType: type, limit: 100, sort: 2 }
      if (cursor) vars.cursor = cursor
      const r = await gql.call('feedbackForAuthor', vars)
      const d = r.json?.data?.feedbackForAuthor
      if (!d) { log(`  [warn] feedbackForAuthor ${type}: ${gqlError(r) || 'no data'}`); break }
      items.push(...(d.feedback || []))
      if (d.isComplete || !d.cursor || !(d.feedback || []).length) break
      cursor = d.cursor
      await sleep(100)
    }
    writeJSON(path.join(dir, 'feedback', type + '.json'), items)
    total[type] = items.length
  }
  log('  authored feedback: ' + JSON.stringify(total))
  return total
}

async function fetchAllReplies(ctx, expandKey) {
  const { gql } = ctx
  const reps = []
  let cursor = null
  for (let p = 0; p < 60; p++) {
    const vars = { postKey: expandKey, limit: 50 }
    if (cursor) vars.cursor = cursor
    const r = await gql.call('getFeedbackRepliesPage', vars)
    const pg = r.json?.data?.feedbackRepliesPaginated
    if (r.status !== 200 || !pg) break
    reps.push(...(pg.feedback || []))
    if (pg.isComplete || !pg.cursor || !(pg.feedback || []).length) break
    cursor = pg.cursor
    await sleep(80)
  }
  return reps
}

async function stepComments(ctx, ids) {
  const { gql, dir, log } = ctx
  const outDir = path.join(dir, 'programs/comments')
  fs.mkdirSync(outDir, { recursive: true })
  const todo = ids.filter(id => !fs.existsSync(path.join(outDir, id + '.json')))
  let done = 0, nComments = 0, nReplies = 0
  for (const id of todo) {
    const out = { id, COMMENT: [], QUESTION: [], PROJECT_HELP_QUESTION: [], answers: {}, replies: {} }
    let ok = true
    for (const type of COMMENT_TYPES) {
      let cursor = null
      for (let p = 0; p < 60; p++) {
        const vars = { topicId: id, focusKind: 'Scratchpad', feedbackType: type, limit: 100, currentSort: 2 }
        if (cursor) vars.cursor = cursor
        const r = await gql.call('feedbackQuery', vars)
        const fb = r.json?.data?.feedback
        if (r.status !== 200 || !fb) { ok = false; break }
        out[type].push(...(fb.feedback || []))
        if (fb.isComplete || !fb.cursor || !(fb.feedback || []).length) break
        cursor = fb.cursor
        await sleep(60)
      }
      if (!ok) break
      await sleep(60)
    }
    if (!ok) { log(`  [warn] comments for ${id}: ${gqlError({ status: 500 })}`); continue }
    for (const q of out.QUESTION) {
      if (!(q.answerCount > 0) || !q.expandKey) continue
      const r = await gql.call('FeedbackAnswers', { parentKey: q.expandKey })
      const ans = r.json?.data?.feedbackByKey?.answers
      if (Array.isArray(ans) && ans.length) out.answers[q.expandKey] = ans
      await sleep(60)
    }
    const all = [...out.COMMENT, ...out.QUESTION, ...out.PROJECT_HELP_QUESTION, ...Object.values(out.answers).flat()]
    for (const item of all) {
      if (!(item.replyCount > 0) || !item.expandKey) continue
      const reps = await fetchAllReplies(ctx, item.expandKey)
      if (reps.length) { out.replies[item.expandKey] = reps; nReplies += reps.length }
      await sleep(60)
    }
    nComments += out.COMMENT.length + out.QUESTION.length + out.PROJECT_HELP_QUESTION.length
    writeJSON(path.join(outDir, id + '.json'), out)
    done++
    if (done % 20 === 0) log(`  comments: ${done}/${todo.length} programs (${nComments} comments, ${nReplies} replies)`)
  }
  log(`  comments: ${done} programs processed${todo.length - done ? `, ${todo.length - done} failed` : ''}`)
}

async function stepAuthBasics(ctx) {
  const { gql, kaid, dir, log } = ctx
  const authDir = path.join(dir, 'auth')
  fs.mkdirSync(authDir, { recursive: true })
  const jobs = [
    ['getFullUserProfile', { kaid }, 'auth_user_profile.json'],
    ['getCombinedBadges', { kaid, spotlightBadgeSlug: 'sally-ride' }, 'auth_combined_badges.json'],
    ['getPublicBadgesForProfiles', { kaid }, 'auth_public_badges.json'],
    ['getAccountSettings', { targetKaid: kaid }, 'auth_account_settings.json'],
    ['getEmailSettings', { targetKaid: kaid }, 'auth_email_settings.json'],
    ['getNotificationsForUser', { after: null }, 'auth_notifications.json'],
    ['getLoginSessions', {}, 'auth_login_sessions.json'],
    ['userSummaryQuery', { kaid }, 'auth_user_summary.json'],
    ['userStatisticsQuery', { kaid }, 'auth_user_statistics.json'],
  ]
  for (const [name, vars, file] of jobs) {
    const r = await gql.call(name, vars)
    const err = gqlError(r)
    if (err) { log(`  [warn] ${name}: ${err}`); continue }
    writeText(path.join(authDir, file), r.body)
    await sleep(80)
  }
  log('  signed-in basics saved')
}

async function stepProgress(ctx) {
  const { gql, dir, log, opt } = ctx
  const authDir = path.join(dir, 'auth')
  fs.mkdirSync(authDir, { recursive: true })

  const topics = await gql.call('learnMenuTopicsQuery', { region: opt.region })
  const menu = topics.json?.data?.learnMenuTopics
  if (!Array.isArray(menu)) { log('  [warn] learnMenuTopicsQuery: ' + (gqlError(topics) || 'no data')); return }
  writeText(path.join(authDir, 'learn_menu_topics.json'), topics.body)
  const slugs = [...new Set(menu.flatMap(t => t.children || []).map(c => c.slug).filter(Boolean))]

  const rows = []
  for (let i = 0; i < slugs.length; i += 50) {
    const r = await gql.call('getLearnMenuProgress', { slugs: slugs.slice(i, i + 50) })
    rows.push(...(r.json?.data?.user?.courseProgressesBySlug || []))
    await sleep(80)
  }
  writeJSON(path.join(authDir, 'auth_learn_menu_progress.json'), rows)
  const ids = [...new Set(rows.map(r => r.curationNode?.id).filter(Boolean))]
  const cps = []
  for (let i = 0; i < ids.length; i += 25) {
    const r = await gql.call('courseProgresses', { courseIds: ids.slice(i, i + 25) })
    if (r.json?.errors) { log('  [warn] courseProgresses: ' + gqlError(r)); break }
    cps.push(...(r.json?.data?.user?.courseProgressesV2 || []))
    await sleep(80)
  }
  writeJSON(path.join(authDir, 'auth_course_progresses.json'), cps)
  const units = [...new Set(cps.flatMap(c => (c.unitProgresses || []).map(u => u.curationNode?.id)).filter(Boolean))]
  log(`  progress: ${rows.length} courses with activity, ${units.length} units`)
  const tmDir = path.join(authDir, 'topic_mastery')
  fs.mkdirSync(tmDir, { recursive: true })
  let done = 0
  for (const unitId of units) {
    const file = path.join(tmDir, safeName(unitId) + '.json')
    if (fs.existsSync(file)) continue
    const r = await gql.call('getUserInfoForTopicProgressMastery', { topicId: unitId })
    if (r.status === 200 && r.json?.data?.user) writeText(file, r.body)
    done++
    if (done % 100 === 0) log(`  unit mastery: ${done}/${units.length}`)
    await sleep(120)
  }
  log(`  unit mastery files: ${fs.readdirSync(tmDir).filter(f => f.endsWith('.json')).length}/${units.length}`)
}

// ------------------------------------------------------------------ summary + docs

function buildExport(ctx, feedbackCounts, opts) {
  const { dir, kaid } = ctx
  const rd = (f, fallback = null) => { try { return readJSON(path.join(dir, f)) } catch { return fallback } }
  const prof = rd('getFullUserProfile.json')?.data?.user || {}
  const stats = rd('userStatisticsQuery.json')?.data?.userSummary?.statistics || {}
  const showcaseBadges = (rd('getPublicBadgesForProfiles.json')?.data?.user?.profile?.badges) || []
  const showcasePrograms = (rd('getProfileWidgetPrograms.json')?.data?.user?.profile?.programs) || []
  const avatar = rd('avatarDataForProfile.json')?.data?.user?.avatar || null
  const plist = rd('programs/programs_list.json')?.programs || []

  const programs = plist.map(p => {
    const d = rd(`programs/json/${p.id}.json`)?.data?.programById
    if (!d) return { id: p.id, title: p.translatedTitle || p.title || '', votes: p.sumVotesIncremented, spinoffs: p.displayableSpinoffCount, created: null, editorType: null, code_chars: 0, url: KA + (p.url || '') }
    const r = d.revision || {}
    return {
      id: p.id, title: d.translatedTitle || d.title || '', votes: d.sumVotesIncremented, spinoffs: d.spinoffCount,
      created: d.created, editorType: r.editorType || null, code_chars: (r.code || '').length,
      url: KA + (d.url || p.url || ''),
    }
  })

  const feedback = {}
  for (const t of FEEDBACK_TYPES) { const v = rd(`feedback/${t}.json`); if (v) feedback[t] = v }

  const commentRows = []
  const commentsDir = path.join(dir, 'programs/comments')
  if (fs.existsSync(commentsDir)) {
    for (const f of fs.readdirSync(commentsDir).filter(f => f.endsWith('.json'))) {
      try {
        const j = readJSON(path.join(commentsDir, f))
        const answers = Object.values(j.answers || {}).flat().length
        const replies = Object.values(j.replies || {}).flat().length
        commentRows.push({ id: j.id, comment: (j.COMMENT || []).length, question: (j.QUESTION || []).length, help: (j.PROJECT_HELP_QUESTION || []).length, answers, replies })
      } catch {}
    }
  }
  commentRows.sort((a, b) => (b.comment + b.question + b.help + b.answers) - (a.comment + a.question + a.help + a.answers))

  // signed-in summary, if present
  let signedIn = null
  const aProf = rd('auth/auth_user_profile.json')?.data?.user
  if (aProf) {
    const acc = rd('auth/auth_account_settings.json')?.data?.target || {}
    const cb = (rd('auth/auth_combined_badges.json')?.data?.user?.badges) || []
    const pb = (rd('auth/auth_public_badges.json')?.data?.user?.profile?.badges) || []
    const nt = rd('auth/auth_notifications.json')?.data?.user?.notifications?.notifications || []
    const ss = rd('auth/auth_login_sessions.json')?.data?.user?.loginSessionsAndMore?.sessions || []
    const em = rd('auth/auth_email_settings.json')?.data?.target || {}
    const lmp = rd('auth/auth_learn_menu_progress.json') || []
    const cps = rd('auth/auth_course_progresses.json') || []
    const units = cps.flatMap(c => c.unitProgresses || [])
    const tmDir = path.join(dir, 'auth/topic_mastery')
    const statuses = {}
    let nFiles = 0, nItems = 0
    if (fs.existsSync(tmDir)) {
      for (const f of fs.readdirSync(tmDir).filter(f => f.endsWith('.json'))) {
        try {
          const u = readJSON(path.join(tmDir, f)).data.user
          nFiles++
          for (const it of u.contentItemProgresses || []) { nItems++; const s = it.completionStatus || '?'; statuses[s] = (statuses[s] || 0) + 1 }
        } catch {}
      }
    }
    signedIn = {
      profile: { email: aProf.email, authEmails: aProf.authEmails, birthMonthYear: aProf.birthMonthYear, joined: aProf.joined, points: aProf.points, countVideosCompleted: aProf.countVideosCompleted, isSelf: aProf.isSelf, lastLoginCountry: aProf.lastLoginCountry },
      account_settings: { birthdate: acc.birthdate, age: acc.age, hasPassword: acc.hasPassword, isEmailVerified: acc.isEmailVerified, isTotpTwoFactorEnabled: acc.isTotpTwoFactorEnabled, googlePrimaryEmail: acc.googlePrimaryEmail, applePrimaryEmail: acc.applePrimaryEmail, microsoftPrimaryEmail: acc.microsoftPrimaryEmail, colorSchemePreference: acc.colorSchemePreference, homepage: acc.homepage, playbackRate: acc.playbackRate },
      badges: cb.map(b => ({ description: b.badge?.description, badgeCategory: b.badge?.badgeCategory, count: b.count, lastEarnedDate: b.lastEarnedDate, slug: b.badge?.slug })),
      badge_types: cb.length,
      badges_total: cb.reduce((s, b) => s + (b.count || 0), 0),
      showcase_badges: pb.map(b => b.description),
      email: em.email || null,
      email_subscriptions: Object.fromEntries(Object.entries(em.emailSubscriptions || {}).filter(([k]) => k !== '__typename').map(([k, v]) => [k, v && typeof v === 'object' && 'checked' in v ? v.checked : v])),
      notifications_latest: nt.map(n => ({ type: n.__typename, date: n.date, read: n.read, url: n.url })),
      login_sessions: ss.map(s => ({ platform: s.platform, browser: s.browser, lastUpdatedAt: s.lastUpdatedAt, current: s.isCurrentSession })),
      learning: {
        courses_with_activity: lmp.length,
        courses_with_mastery: lmp.filter(r => ((r.currentMastery || {}).skillsProficient || 0) > 0).length,
        course_details: cps.length, units: units.length, unit_mastery_files: nFiles,
        items_total: nItems, item_statuses: statuses,
      },
    }
  }

  return {
    exported_at: new Date().toISOString(),
    source: 'Khan Academy internal GraphQL API (public profile data' + (signedIn ? ' + signed-in self data' : '') + ')',
    kaid,
    username: prof.username || null,
    profile: { kaid, username: prof.username, nickname: prof.nickname, bio: prof.bio, joined: prof.joined, points: prof.points, countVideosCompleted: prof.countVideosCompleted, profileRoot: prof.profileRoot, badgeCounts: prof.badgeCounts },
    avatar,
    statistics: stats,
    profile_showcase_badges: showcaseBadges,
    profile_showcase_programs: showcasePrograms,
    programs,
    feedback,
    program_comments: {
      programs: commentRows.length,
      programs_with_comments: commentRows.filter(r => r.comment + r.question + r.help + r.answers > 0).length,
      counts: { COMMENT: commentRows.reduce((s, r) => s + r.comment, 0), QUESTION: commentRows.reduce((s, r) => s + r.question, 0), PROJECT_HELP_QUESTION: commentRows.reduce((s, r) => s + r.help, 0), answers: commentRows.reduce((s, r) => s + r.answers, 0), replies: commentRows.reduce((s, r) => s + r.replies, 0) },
    },
    signed_in: signedIn,
    not_downloaded: [
      'Raw activity logs (getUserProgressDump): per-attempt problem logs with timestamps, hints, time taken, IP; per-video seconds watched. API returns rawLogs: null for non-admin accounts.',
      'The list of votes cast (the profile shows a count only).',
      'The list of flags raised (count only).',
      'Coach / classroom roster names.',
      'Notifications older than the latest 10.',
      'Deleted or hidden content.',
      'Program thumbnails and badge icon images (URLs stored; avatar SVG is downloaded).',
    ],
  }
}

function writeDocs(ctx, ex, opts) {
  const { dir, kaid, log } = ctx
  const profileLines = [
    ['KAID', kaid],
    ['Username', ex.profile.username],
    ['Nickname', ex.profile.nickname],
    ['Bio', (ex.profile.bio || '').replace(/\n/g, ' ')],
    ['Joined', ex.profile.joined],
    ['Energy points', ex.profile.points],
    ['Videos completed', ex.profile.countVideosCompleted],
    ['Badge counts', ex.profile.badgeCounts],
  ]
  const s = ex.statistics || {}
  const lines = []
  lines.push(`# Khan Academy export: @${ex.profile.username} (\`${kaid}\`)`, '')
  lines.push(`Exported ${ex.exported_at.slice(0, 10)} from Khan Academy's internal GraphQL API, through a real browser tab.`, '')
  lines.push('## Profile', '', '| Field | Value |', '|---|---|')
  for (const [k, v] of profileLines) lines.push(`| ${k} | ${v ?? ''} |`)
  lines.push('', `Discussion statistics: ${s.questions ?? '?'} questions, ${s.answers ?? '?'} answers, ${s.comments ?? '?'} tips & thanks, ${s.replies ?? '?'} program comments, ${s.projectquestions ?? '?'} project help requests, ${s.projectanswers ?? '?'} project answers, ${s.votes ?? '?'} votes.`, '')
  lines.push('## Contents', '', '| Path | Contents |', '|---|---|')
  lines.push('| `export.json` | Everything consolidated. |')
  lines.push('| `getFullUserProfile.json`, `userStatisticsQuery.json`, `getProfileWidgetPrograms.json`, `avatarDataForProfile.json`, `getPublicBadgesForProfiles.json` | Raw API responses. |')
  lines.push('| `avatar.svg` | Profile avatar. |')
  lines.push(`| \`programs/programs_list.json\` | All ${ex.programs.length} authored programs. |`)
  lines.push('| `programs/json/<id>.json` | Full response per program (metadata, revision, code, votes, forks). |')
  lines.push('| `programs/code/<id>__<slug>.<ext>` | Source code of each program. |')
  lines.push('| `programs_index.tsv` | One line per program. |')
  if (opts.comments) lines.push('| `programs/comments/<id>.json` | Comments other people left on each program (COMMENT, QUESTION, PROJECT_HELP_QUESTION, question answers, replies). |')
  lines.push('| `feedback/<TYPE>.json` | Authored discussion history, one file per type. |')
  lines.push('| `discussion_history.md` | Human-readable dump of authored comments/questions/answers. |')
  if (ex.signed_in) lines.push('| `auth/` | Signed-in data: profile email/birthdate, full badge inventory with dates, account/email settings, notifications, login sessions, course progress, `topic_mastery/<unit>.json`. |')
  lines.push('')

  if (ex.program_comments?.programs) {
    const c = ex.program_comments.counts
    lines.push('## Comments other people left on the programs', '', '| Metric | Count |', '|---|---|')
    lines.push(`| Programs with comments | ${ex.program_comments.programs_with_comments} of ${ex.program_comments.programs} |`)
    lines.push(`| Tips & thanks (COMMENT) | ${c.COMMENT} |`, `| Questions | ${c.QUESTION} |`, `| Question answers | ${c.answers} |`, `| Project help requests | ${c.PROJECT_HELP_QUESTION} |`, `| Replies | ${c.replies} |`, '')
  }
  if (ex.signed_in) {
    const a = ex.signed_in
    lines.push('## Signed-in data (self-only) - `auth/`', '', '| | |', '|---|---|')
    lines.push(`| Email | ${a.profile.email} |`, `| Birth month / year | ${a.profile.birthMonthYear} |`, `| Joined | ${a.profile.joined} |`, `| Energy points | ${a.profile.points} |`, `| Videos completed | ${a.profile.countVideosCompleted} |`)
    lines.push(`| Badges earned | ${a.badges_total} across ${a.badge_types} types, with dates |`, `| Showcase badges | ${a.showcase_badges.join(', ')} |`)
    lines.push(`| Notifications | latest ${a.notifications_latest.length} |`, `| Login sessions | ${a.login_sessions.length} |`)
    lines.push(`| Courses with mastery | ${a.learning.courses_with_mastery} of ${a.learning.courses_with_activity} listed (${a.learning.units} units) |`, `| Item progress | ${JSON.stringify(a.learning.item_statuses)} of ${a.learning.items_total} items |`, '')
  }
  lines.push('## Not downloaded', '')
  for (const n of ex.not_downloaded) lines.push('- ' + n)
  lines.push('')
  lines.push('## Notes', '', '- Queries and hashes come from the community-maintained [bhavjitChauhan/khan-api](https://github.com/bhavjitChauhan/khan-api) `safelist` branch; Khan Academy can change its API at any time.', '- Data is from Khan Academy\'s internal API, not an official export.', '')
  writeText(path.join(dir, 'README.md'), lines.join('\n'))

  const hist = [`# Discussion history: @${ex.profile.username} (${kaid})`, '']
  for (const t of ['REPLY', 'COMMENT', 'QUESTION', 'ANSWER', 'ALL_PROJECT_QUESTION', 'ALL_PROJECT_ANSWER']) {
    const items = ex.feedback[t] || []
    hist.push(`## ${HISTORY_LABELS[t]} - ${items.length}`)
    for (const x of [...items].sort((a, b) => String(a.date || '').localeCompare(String(b.date || '')))) {
      const focus = x.focus?.translatedTitle || ''
      const d = String(x.date || '').slice(0, 10)
      const votes = Number.isInteger(x.sumVotesIncremented) ? (x.sumVotesIncremented > 0 ? '+' : '') + x.sumVotesIncremented : ''
      hist.push(`### ${d} | ${focus || x.focusUrl || ''} ${votes}`, String(x.content || '').trim(), '')
    }
  }
  writeText(path.join(dir, 'discussion_history.md'), hist.join('\n'))

  const tsv = ['id\tvotes\tspinoffs\tcreated\teditor\tcode_chars\ttitle\turl']
  for (const r of [...ex.programs].sort((a, b) => (b.votes || 0) - (a.votes || 0))) {
    tsv.push([r.id, r.votes, r.spinoffs, r.created, r.editorType, r.code_chars, String(r.title || '').replace(/\t/g, ' '), r.url].join('\t'))
  }
  writeText(path.join(dir, 'programs_index.tsv'), tsv.join('\n') + '\n')

  // per-program comment counts tsv
  const commentsDir = path.join(dir, 'programs/comments')
  if (fs.existsSync(commentsDir)) {
    const rows = ['program_id\tcomments\tquestions\thelp_requests\tanswers\treplies']
    const ids = fs.readdirSync(commentsDir).filter(f => f.endsWith('.json')).map(f => f.slice(0, -5))
    const parsed = []
    for (const id of ids) {
      try {
        const j = readJSON(path.join(commentsDir, id + '.json'))
        parsed.push([id, (j.COMMENT || []).length, (j.QUESTION || []).length, (j.PROJECT_HELP_QUESTION || []).length, Object.values(j.answers || {}).flat().length, Object.values(j.replies || {}).flat().length])
      } catch {}
    }
    parsed.sort((a, b) => (b[1] + b[2] + b[3] + b[4]) - (a[1] + a[2] + a[3] + a[4]))
    for (const r of parsed) rows.push(r.join('\t'))
    writeText(path.join(dir, 'comments_counts.tsv'), rows.join('\n') + '\n')
  }
}

// ------------------------------------------------------------------ main

async function main() {
  const opt = parseArgs(process.argv.slice(2))
  const log = (...a) => console.log(...a)
  const outRoot = path.resolve(opt.out)

  const { hashes, source } = await loadHashes()
  log(`hashes: ${source}`)

  const browserBin = findBrowser(opt.browser)
  if (!browserBin) { console.error('No Chromium-based browser found. Pass --browser <path> or set KA_EXPORT_BROWSER.'); process.exit(1) }
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ka-export-profile-'))
  log(`browser: ${browserBin}`)
  log(`temporary browser profile: ${profileDir}`)
  const child = spawn(browserBin, [
    `--user-data-dir=${profileDir}`, `--remote-debugging-port=${opt.port}`,
    '--no-first-run', '--no-default-browser-check', '--window-size=1200,850', 'about:blank',
  ], { stdio: 'ignore' })
  let signTab = null, workTab = null
  let code = 0
  try {
    if (!(await waitForCdp(opt.port))) throw new Error('browser did not open its debugging port')
    workTab = await openTab(opt.port, KA + '/')
    if (!(await waitForSite(workTab))) throw new Error('could not load khanacademy.org (network or bot challenge?)')
    const gql = makeClient(workTab, hashes)

    // who is signed in (anonymous tab returns user: null)
    let selfUser = (await gql.call('getFullUserProfile', {})).json?.data?.user
    let signedIn = !!(selfUser && selfUser.isSelf && selfUser.kaid)

    if (!signedIn && !opt.publicOnly) {
      signTab = await openTab(opt.port, KA + '/login')
      log(`\nSign in to Khan Academy in the browser window (any account).`)
      log(`Waiting for sign-in to complete... (Ctrl-C to abort)\n`)
      let waited = 0
      while (true) {
        await sleep(3000)
        waited += 3
        const r = await gql.call('getFullUserProfile', {})
        const u = r.json?.data?.user
        if (u && u.isSelf && u.kaid) { selfUser = u; signedIn = true; break }
        if (waited % 30 === 0) log(`still waiting for sign-in... (${waited}s)`)
        if (r.json?.errors?.some?.(e => /No query found|safelist/i.test(e.message || ''))) throw new Error('hash table looks stale; re-run to refresh the safelist')
      }
      log(`signed in as ${selfUser.username} (${selfUser.kaid})`)
    }

    const kaid = opt.kaid || selfUser?.kaid
    if (!kaid) throw new Error('No kaid given and no account signed in. Pass a kaid, or sign in (omit --public-only).')
    const selfIsTarget = signedIn && selfUser.kaid === kaid
    if (signedIn && !selfIsTarget) {
      log(`Note: signed in as ${selfUser.username} (${selfUser.kaid}) but exporting ${kaid}.`)
      log(`      Self-only data needs the account's own sign-in, so this run exports public data only.`)
    }
    log(`exporting ${kaid}${selfIsTarget ? ' (public + signed-in self data)' : ' (public data)'}`)

    const dir = path.join(outRoot, kaid)
    for (const sub of ['programs/json', 'programs/code', 'programs/comments', 'feedback', 'auth']) fs.mkdirSync(path.join(dir, sub), { recursive: true })
    const ctx = { gql, kaid, dir, log, opt }

    log('profile...')
    await stepPublicBasics(ctx)

    log('programs list...')
    let programs = await stepProgramsList(ctx)
    let ids = programs.map(p => p.id)
    if (opt.limit > 0) ids = ids.slice(0, opt.limit)

    log('program details...')
    await stepProgramDetails(ctx, ids)

    log('authored discussion history...')
    const feedbackCounts = await stepFeedback(ctx)

    if (opt.comments) {
      log('comments on programs...')
      await stepComments(ctx, ids)
    }

    if (selfIsTarget) {
      log('signed-in data...')
      await stepAuthBasics(ctx)
      if (opt.progress) { log('learning progress...'); await stepProgress(ctx) }
      else log('learning progress: skipped (--no-progress)')
    } else if (!signedIn && !opt.publicOnly) {
      log('signed-in data: skipped')
    }

    log('writing export.json, README, history...')
    const ex = buildExport(ctx, feedbackCounts, opt)
    writeJSON(path.join(dir, 'export.json'), ex)
    writeJSON(path.join(dir, 'feedback_all.json'), { exported_at: ex.exported_at, kaid, feedback: ex.feedback })
    writeDocs(ctx, ex, opt)

    // zip if available
    const uname = ex.profile.username || kaid
    const zipName = `${uname}_${kaid}_${today()}.zip`
    const z = spawnSync('zip', ['-qr', zipName, kaid], { cwd: outRoot })
    const zipOk = z.status === 0 && fs.existsSync(path.join(outRoot, zipName))

    log('\nDone.')
    log(`  folder: ${dir}`)
    if (zipOk) log(`  zip:    ${path.join(outRoot, zipName)}`)
    log(`  programs: ${ex.programs.length}, authored feedback: ${Object.values(ex.feedback).reduce((s, v) => s + v.length, 0)} items`)
    if (ex.signed_in) log(`  signed-in data included: ${ex.signed_in.badge_types} badge types, ${ex.signed_in.learning.unit_mastery_files} unit files`)
    log(`  export.json has the full "not_downloaded" list.`)
  } catch (e) {
    console.error('\nError: ' + (e?.message || e))
    code = 1
  } finally {
    try { signTab && await signTab.close() } catch {}
    try { workTab && await workTab.close() } catch {}
    try { child.kill('SIGTERM') } catch {}
    if (opt.keepProfileDir) log('temporary profile kept at ' + profileDir)
    else {
      for (let i = 0; i < 5; i++) { try { fs.rmSync(profileDir, { recursive: true, force: true }); break } catch { await sleep(500) } }
    }
  }
  process.exit(code)
}

main()
