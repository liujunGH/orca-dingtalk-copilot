import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { createHash } from 'node:crypto'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import * as main from './worker'

async function waitUntil(check: () => Promise<boolean>, attempts = 200, pause = 20) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (await check()) return
    await delay(pause)
  }
  throw new Error('等待条件超时')
}

async function createDelayedFixture(sendDelayMs: number) {
  const directory = await mkdtemp(join(tmpdir(), 'orca-dingtalk-worker-'))
  const binary = join(directory, 'fixture')
  const source = `#!${process.execPath}
const fs = require('node:fs')
const args = process.argv.slice(2)
const value = flag => { const index = args.indexOf(flag); return index >= 0 ? args[index + 1] : '' }
const output = result => console.log(JSON.stringify({ok:true,result}))
const log = value => fs.appendFileSync(__filename + '.timeline', JSON.stringify({ ...value, at: Date.now() }) + '\\n')
if (args.includes('orchestration') && args.includes('send')) {
  let input = ''
  process.stdin.on('data', chunk => input += chunk)
  process.stdin.on('end', () => {
    const bot = value('--to').replace(/^bot:/, '')
    const chat = value('--chat')
    const subject = value('--subject')
    log({ event:'start', bot, chat, subject })
    setTimeout(() => {
      log({ event:'end', bot, chat, subject })
      output({ message:{ id:'req', to_handle:'orca_session_id:chat' } })
    }, ${sendDelayMs})
  })
} else if (args.includes('agent') && args.includes('read')) {
  output({ orcaSessionId:'chat', state:'done', limited:false, entries:[
    { kind:'message', role:'user', text:'question [Reply: msg req]' },
    { kind:'message', role:'assistant', text:'fixture answer' }
  ] })
} else if (args.includes('plugin') && args.includes('open')) {
  output({ opened: true })
} else if (args.includes('profile') && args.includes('list')) {
  output({ profiles:[] })
} else if (args.includes('bot') && args.includes('list')) {
  output({ bots:[] })
} else {
  process.exit(1)
}
`
  await writeFile(binary, source)
  await chmod(binary, 0o700)
  return { directory, binary }
}

function baseConfig(binary: string, rules: any[]) {
  return {
    profile: 'corp:user', dwsPath: binary, orcaPath: binary, timeoutSeconds: 30, rules
  }
}

test('starts stopped, preserves unknown turns and refuses blank configuration', async () => {
  const host = mockHost({ storage: {
    runtime: {
      jobs: [
        { id: 'old', status: 'working' },
        { id: 'old2', status: 'working' }
      ],
      sessions: {},
      seen: ['old']
    }
  } })
  const worker = await mountWorker(main, { host })
  const state: any = await worker.request('bridge.state')
  assert.equal(state.running, false)
  assert.equal(state.jobs[0].status, 'unknown')
  assert.deepEqual(state.counts, { review: 0, unknown: 2, active: 0, total: 2 })
  let rejected = false
  try { await worker.request('bridge.start') } catch { rejected = true }
  assert.equal(rejected, true)

  const dismissed: any = await worker.request('bridge.dismissUnknown', { id: 'old' })
  assert.equal(dismissed.jobs.find((job: any) => job.id === 'old').status, 'rejected')
  assert.equal(dismissed.counts.unknown, 1)
  const cleared: any = await worker.request('bridge.dismissUnknown', {})
  assert.equal(cleared.jobs.find((job: any) => job.id === 'old2').status, 'rejected')
  assert.equal(cleared.counts.unknown, 0)
  await worker.deactivate()
})

test('inspect reports one CLI failure without hiding the other source', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'orca-dingtalk-inspect-'))
  const binary = join(directory, 'dws-fixture')
  const source = `#!${process.execPath}
console.log(JSON.stringify({success:true,profiles:[{profile:'corp:user',corpName:'公司',userName:'Alice'}]}))
`
  await writeFile(binary, source)
  await chmod(binary, 0o700)
  const host = mockHost({ storage: { config: {
    profile: '', dwsPath: binary, orcaPath: join(directory, 'missing-orca'),
    timeoutSeconds: 30, rules: []
  } } })
  const worker = await mountWorker(main, { host })
  try {
    const result: any = await worker.request('bridge.inspect')
    assert.deepEqual(result.profiles, [{ value: 'corp:user', label: '公司 / Alice' }])
    assert.deepEqual(result.bots, [])
    assert.equal(result.issues.length, 1)
    assert.match(result.issues[0], /Bot/)
  } finally {
    await worker.deactivate()
    await rm(directory, { recursive: true, force: true })
  }
})

test('migrates legacy config to explicit scopes and drops workdir', async () => {
  const host = mockHost({ storage: { config: {
    profile: 'corp:user', dwsPath: 'dws', orcaPath: 'orca', workdir: '/tmp/old',
    timeoutSeconds: 60,
    rules: [{
      id: 'legacy', name: '旧规则', enabled: true, kind: 'group', targets: [],
      bot: '开发', prefix: '#ai ', allowedSenders: '', mode: 'review'
    }]
  } } })
  const worker = await mountWorker(main, { host })
  try {
    const state: any = await worker.request('bridge.state')
    assert.equal(state.config.workdir, undefined)
    assert.equal(state.config.rules[0].kind, 'all-group')
    assert.deepEqual(state.config.rules[0].targets, [])
    assert.equal(state.config.rules[0].sessionMode, 'continuous')
    assert.equal(state.config.rules[0].replyPrompt, '')
    const stored = host.data().storage.config as any
    assert.equal(stored.workdir, undefined)
    assert.equal(stored.rules[0].kind, 'all-group')
  } finally {
    await worker.deactivate()
  }
})

test('different bots run concurrently while same bot and same conversation stay serial', async () => {
  const { directory, binary } = await createDelayedFixture(350)
  const rule = (id: string, name: string, target: string, bot: string) => ({
    id, name, enabled: true, kind: 'group', targets: [target], bot,
    prefix: '#ai ', allowedSenders: '', mode: 'review', sessionMode: 'single', replyPrompt: ''
  })
  const host = mockHost({ storage: { config: baseConfig(binary, [
    rule('a', 'A', 'cid', 'BotA'),
    rule('b', 'B', 'cid2', 'BotA'),
    rule('c', 'C', 'cid3', 'BotB'),
    rule('d', 'D', 'cid', 'BotB')
  ]) } })
  const worker = await mountWorker(main, { host })
  try {
    await worker.request('bridge.simulate', { ruleId: 'a', content: 'a' })
    await worker.request('bridge.simulate', { ruleId: 'b', content: 'b' })
    await worker.request('bridge.simulate', { ruleId: 'c', content: 'c' })
    await worker.request('bridge.simulate', { ruleId: 'd', content: 'd' })
    await waitUntil(async () => {
      const state: any = await worker.request('bridge.state')
      return state.jobs.length === 4 && state.jobs.every((job: any) => job.status === 'review')
    }, 400, 20)
    const timeline = (await readFile(binary + '.timeline', 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    const startOf = (name: string) => timeline.find((item: any) => String(item.subject).startsWith(`${name}｜模拟测试：`) && item.event === 'start')
    const endOf = (name: string) => timeline.find((item: any) => String(item.subject).startsWith(`${name}｜模拟测试：`) && item.event === 'end')
    const aStart = startOf('A'), aEnd = endOf('A')
    const bStart = startOf('B'), bEnd = endOf('B')
    const cStart = startOf('C'), cEnd = endOf('C')
    const dStart = startOf('D'), dEnd = endOf('D')
    assert.ok(aStart && aEnd && bStart && bEnd && cStart && cEnd && dStart && dEnd)
    const overlaps = (xStart: number, xEnd: number, yStart: number, yEnd: number) =>
      xStart < yEnd && yStart < xEnd
    assert.ok(overlaps(aStart.at, aEnd.at, cStart.at, cEnd.at), '不同 Bot 应并发执行')
    assert.ok(!overlaps(aStart.at, aEnd.at, bStart.at, bEnd.at), '同一 Bot 应串行执行')
    assert.ok(!overlaps(aStart.at, aEnd.at, dStart.at, dEnd.at), '同一会话不应并发执行')
  } finally {
    await worker.deactivate()
    await rm(directory, { recursive: true, force: true })
  }
})

test('stop marks active tasks unknown and dismissUnknown clears all blockers', async () => {
  const { directory, binary } = await createDelayedFixture(3000)
  const rule = (id: string, target: string, bot: string) => ({
    id, name: id, enabled: true, kind: 'group', targets: [target], bot,
    prefix: '#ai ', allowedSenders: '', mode: 'review', sessionMode: 'single', replyPrompt: ''
  })
  const host = mockHost({ storage: { config: baseConfig(binary, [
    rule('one', 'cid', 'BotA'),
    rule('two', 'cid2', 'BotB')
  ]) } })
  const worker = await mountWorker(main, { host })
  try {
    await worker.request('bridge.simulate', { ruleId: 'one', content: 'one' })
    await worker.request('bridge.simulate', { ruleId: 'two', content: 'two' })
    await waitUntil(async () => {
      try {
        const lines = (await readFile(binary + '.timeline', 'utf8')).trim().split('\n')
        return lines.length >= 2
      } catch {
        return false
      }
    })
    const beforeSwitch: any = await worker.request('bridge.state')
    let switchError = ''
    try {
      await worker.request('bridge.save', { ...beforeSwitch.config, profile: 'other:user' })
    } catch (failure) { switchError = String(failure) }
    assert.match(switchError, /任务处理中/)
    assert.equal((await worker.request('bridge.state') as any).config.profile, 'corp:user')
    await worker.request('bridge.stop')
    const stopped: any = await worker.request('bridge.state')
    assert.equal(stopped.running, false)
    assert.deepEqual(stopped.jobs.map((job: any) => job.status), ['unknown', 'unknown'])
    assert.equal(stopped.counts.unknown, 2)
    const cleared: any = await worker.request('bridge.dismissUnknown', {})
    assert.deepEqual(cleared.jobs.map((job: any) => job.status), ['rejected', 'rejected'])
    assert.equal(cleared.counts.unknown, 0)
  } finally {
    await worker.deactivate()
    await rm(directory, { recursive: true, force: true })
  }
})

test('history queries page all retained jobs without duplicates and filter beyond the initial snapshot', async () => {
  const jobs = Array.from({ length: 45 }, (_, index) => ({
    id: `history-${index}`, ruleId: 'rule', ruleName: '历史规则', bot: 'Bot', profile: 'corp:user',
    conversation: 'cid', sender: 'alice', message: `m-${index}`, question: `问题 ${index}`,
    answer: index === 44 ? '深处的关键词' : '回复', status: 'sent',
    createdAt: new Date(Date.UTC(2026, 11, 16, 0, index)).toISOString()
  }))
  const host = mockHost({ storage: { runtime: { jobs, sessions: {}, seen: [] } } })
  const worker = await mountWorker(main, { host })
  try {
    const state: any = await worker.request('bridge.state')
    assert.equal(state.jobs.length, 30)
    const seen: string[] = []
    for (let pageIndex = 0; pageIndex < 4; pageIndex++) {
      const page: any = await worker.request('bridge.jobs', { exclude: seen, status: 'sent' })
      assert.equal(page.total, 45)
      assert.ok(page.jobs.length <= 20)
      for (const job of page.jobs) {
        assert.equal(seen.includes(job.id), false)
        seen.push(job.id)
      }
      if (!page.hasMore) break
    }
    assert.equal(seen.length, 45)
    const search: any = await worker.request('bridge.jobs', { query: '深处的关键词' })
    assert.deepEqual(search.jobs.map((job: any) => job.id), ['history-44'])
    const empty: any = await worker.request('bridge.jobs', { status: 'review' })
    assert.equal(empty.total, 0)
    assert.equal(empty.hasMore, false)
  } finally { await worker.deactivate() }
})

test('startup notice reflects saved rules and save clears staged panel drafts', async () => {
  const config = {
    profile: 'corp:user', dwsPath: 'dws', orcaPath: 'orca', timeoutSeconds: 30,
    rules: [{
      id: 'rule_1', name: '全部群聊', enabled: true, kind: 'all-group', targets: [],
      bot: 'Bot', prefix: '#ai ', allowedSenders: '', mode: 'review', sessionMode: 'continuous', replyPrompt: ''
    }]
  }
  const host = mockHost({ storage: { config } })
  const worker = await mountWorker(main, { host })
  try {
    const state: any = await worker.request('bridge.state')
    assert.equal(state.running, false)
    assert.match(state.notice, /点击“启动监听”/)
    assert.equal(await worker.request('bridge.readDraft'), null)
    const draft = { config: { ...config, rules: [{ ...config.rules[0], name: '未保存草稿' }] }, base: config, dirty: true, selected: 'rule_1' }
    await worker.request('bridge.stageDraft', draft)
    const staged: any = await worker.request('bridge.readDraft')
    assert.equal(staged.dirty, true)
    assert.equal(staged.config.rules[0].name, '未保存草稿')
    await worker.request('bridge.save', config)
    assert.equal(await worker.request('bridge.readDraft'), null)
  } finally { await worker.deactivate() }
})

test('clearHistory removes only terminal jobs and keeps sessions', async () => {
  const baseJob = (id: string, status: string) => ({
    id, ruleId: 'rule', ruleName: '历史规则', bot: 'Bot', profile: 'corp:user',
    conversation: 'cid', sender: 'alice', message: `m-${id}`, question: `问题 ${id}`,
    answer: status === 'sent' ? '回复' : '', status,
    createdAt: '2026-12-16T00:00:00.000Z'
  })
  const sessionKey = createHash('sha256')
    .update(JSON.stringify(['corp:user', 'rule', 'Bot', 'cid', 'alice'])).digest('hex')
  const host = mockHost({ storage: { runtime: {
    jobs: [
      baseJob('keep-unknown', 'unknown'),
      baseJob('keep-review', 'review'),
      baseJob('drop-sent', 'sent'),
      baseJob('drop-rejected', 'rejected'),
      baseJob('drop-simulated', 'simulated'),
      baseJob('drop-cancelled', 'cancelled')
    ],
    sessions: { [sessionKey]: 'chat-keep' },
    seen: ['m-keep']
  } } })
  const worker = await mountWorker(main, { host })
  try {
    const cleared: any = await worker.request('bridge.clearHistory')
    assert.deepEqual(cleared.jobs.map((job: any) => job.id).sort(), ['keep-review', 'keep-unknown'])
    assert.equal(cleared.jobs.find((job: any) => job.id === 'keep-unknown').hasSession, true)
    assert.equal(cleared.jobs.find((job: any) => job.id === 'keep-unknown').sessionChat, 'chat-keep')
    assert.match(cleared.notice, /已清理 4 条/)
    const again: any = await worker.request('bridge.clearHistory')
    assert.match(again.notice, /没有可清理/)
  } finally { await worker.deactivate() }
})


test('unknown retry only permits proven pre-send stages and rejects ambiguous delivery', async () => {
  for (const stage of ['bot', 'timeout', 'response', 'send', 'storage', 'other', undefined]) {
    const host = mockHost({ storage: { runtime: { jobs: [{
      id: 'retry', ruleId: 'missing', ruleName: 'test', bot: 'bot', profile: 'corp:user',
      conversation: 'group', sender: 'user', message: 'test', question: 'test', answer: '',
      status: 'unknown', errorStage: stage, createdAt: new Date().toISOString()
    }], sessions: {}, seen: [] } } })
    const worker = await mountWorker(main, { host })
    try {
      let allowed = true
      try { await worker.request('bridge.retryJob', { id: 'retry' }) } catch { allowed = false }
      assert.equal(allowed, ['bot', 'timeout', 'response'].includes(stage || ''), String(stage))
    } finally { await worker.deactivate() }
  }
})


test('status bar command opens rules and navigation is consumed once', async () => {
  const { directory, binary } = await createDelayedFixture(0)
  const worker = await mountWorker(main, { host: mockHost({ storage: { config: baseConfig(binary, []) } }) })
  try {
    await worker.command('bridge.showRules')
    assert.equal(await worker.request('bridge.navigation'), 'rules')
    assert.equal(await worker.request('bridge.navigation'), null)
    assert.equal((await worker.request('bridge.state') as any).counts.total, 0)
  } finally { await worker.deactivate(); await rm(directory, { recursive: true, force: true }) }
})

test('bridge.state and bridge.jobs omit undefined properties for strict JSON transport', async () => {
  const hasUndefined = (value: unknown): boolean => {
    if (value === undefined) return true
    if (Array.isArray(value)) return value.some(hasUndefined)
    if (value && typeof value === 'object') return Object.values(value).some(hasUndefined)
    return false
  }
  const host = mockHost({
    storage: {
      runtime: {
        jobs: [{
          id: 'sim1', ruleId: 'r1', ruleName: '测试规则', bot: 'bot', profile: 'corp:user',
          conversation: 'sim-at-r1', sender: 'sim-sender-r1', message: 'm1', question: '1',
          answer: '1', status: 'review', simulated: true, createdAt: new Date().toISOString()
        }],
        sessions: {},
        seen: []
      }
    }
  })
  const worker = await mountWorker(main, { host })
  try {
    const state = await worker.request('bridge.state') as any
    const page = await worker.request('bridge.jobs', { status: 'all' }) as any
    assert.equal(hasUndefined(state), false, 'bridge.state must not contain undefined values')
    assert.equal(hasUndefined(page), false, 'bridge.jobs must not contain undefined values')
    assert.equal('conversationName' in state.jobs[0], false)
    assert.equal('conversationName' in page.jobs[0], false)
  } finally {
    await worker.deactivate()
  }
})

test('syncResult rejects send/storage/auto unknown jobs and syncs execOnly when rule is switched to exec', async () => {
  const { directory, binary } = await createDelayedFixture(10)
  const execRule = {
    id: 'r1', name: '切换为仅执行', enabled: true, kind: 'group', targets: ['cid'],
    bot: 'Bot', prefix: '#ai ', allowedSenders: '', mode: 'exec', sessionMode: 'single', replyPrompt: ''
  }
  const nowIso = new Date().toISOString()
  const host = mockHost({
    storage: {
      config: baseConfig(binary, [execRule]),
      runtime: {
        jobs: [
          {
            id: 'unk-send-auto', ruleId: 'r1', ruleName: '规则', bot: 'Bot', profile: 'corp:user',
            conversation: 'cid', sender: 'alice', message: 'm1', question: 'q1', answer: 'draft',
            status: 'unknown', errorStage: 'send', auto: true, sessionChat: 'chat', requestId: 'req',
            createdAt: nowIso
          },
          {
            id: 'unk-storage', ruleId: 'r1', ruleName: '规则', bot: 'Bot', profile: 'corp:user',
            conversation: 'cid', sender: 'alice', message: 'm2', question: 'q2', answer: 'draft',
            status: 'unknown', errorStage: 'storage', sessionChat: 'chat', requestId: 'req',
            createdAt: nowIso
          },
          {
            id: 'unk-auto-only', ruleId: 'r1', ruleName: '规则', bot: 'Bot', profile: 'corp:user',
            conversation: 'cid', sender: 'alice', message: 'm3', question: 'q3', answer: 'draft',
            status: 'unknown', auto: true, sessionChat: 'chat', requestId: 'req',
            createdAt: nowIso
          },
          {
            id: 'unk-timeout', ruleId: 'r1', ruleName: '规则', bot: 'Bot', profile: 'corp:user',
            conversation: 'cid', sender: 'alice', message: 'm4', question: 'q4', answer: '',
            status: 'unknown', errorStage: 'timeout', sessionChat: 'chat', requestId: 'req',
            createdAt: nowIso
          }
        ],
        sessions: {},
        seen: []
      }
    }
  })
  const worker = await mountWorker(main, { host })
  try {
    for (const id of ['unk-send-auto', 'unk-storage', 'unk-auto-only']) {
      let rejected = false
      try { await worker.request('bridge.syncResult', { id }) } catch { rejected = true }
      assert.equal(rejected, true, `syncResult must reject ${id}`)
    }
    const beforeState: any = await worker.request('bridge.state')
    assert.equal(beforeState.autoUsageToday, 2, 'rejected syncResult must preserve autoUsageToday')
    assert.equal(beforeState.jobs.find((job: any) => job.id === 'unk-send-auto')?.auto, true)

    const synced: any = await worker.request('bridge.syncResult', { id: 'unk-timeout' })
    const syncedJob = synced.jobs.find((job: any) => job.id === 'unk-timeout')
    assert.equal(syncedJob.status, 'executed')
    assert.equal(syncedJob.execOnly, true, 'syncResult under exec rule must set execOnly = true')
    assert.equal(syncedJob.answer, 'fixture answer')
  } finally {
    await worker.deactivate()
    await rm(directory, { recursive: true, force: true })
  }
})

test('retryJob keeps answer as string so reloading while queued or working preserves the job', async () => {
  const { directory, binary } = await createDelayedFixture(1500)
  const retryRule = {
    id: 'r1', name: '重试规则', enabled: true, kind: 'group', targets: ['cid'],
    bot: 'Bot', prefix: '#ai ', allowedSenders: '', mode: 'review', sessionMode: 'single', replyPrompt: ''
  }
  const host = mockHost({
    storage: {
      config: baseConfig(binary, [retryRule]),
      runtime: {
        jobs: [{
          id: 'retry-persist', ruleId: 'r1', ruleName: '重试规则', bot: 'Bot', profile: 'corp:user',
          conversation: 'cid', sender: 'alice', message: 'm1', question: 'q1', answer: 'old answer',
          status: 'review', createdAt: new Date().toISOString()
        }],
        sessions: {},
        seen: []
      }
    }
  })
  const worker1 = await mountWorker(main, { host })
  try {
    const retried: any = await worker1.request('bridge.retryJob', { id: 'retry-persist' })
    const job = retried.jobs.find((item: any) => item.id === 'retry-persist')
    assert.equal(typeof job.answer, 'string')
    assert.equal(job.answer, '')
    const storedJob = (host.data().storage as Record<string, any>)['job.retry-persist']
    assert.equal(typeof storedJob?.answer, 'string', 'persisted retried job must keep string answer')
  } finally {
    await worker1.deactivate()
  }
  const worker2 = await mountWorker(main, { host })
  try {
    const reloaded: any = await worker2.request('bridge.state')
    const recovered = reloaded.jobs.find((item: any) => item.id === 'retry-persist')
    assert.ok(recovered, 'retried job must survive reload instead of being dropped by validStoredJob')
    assert.equal(recovered.status, 'unknown')
  } finally {
    await worker2.deactivate()
    await rm(directory, { recursive: true, force: true })
  }
})

