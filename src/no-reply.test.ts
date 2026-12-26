import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { createHash } from 'node:crypto'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import * as main from './worker'

async function waitUntil(check: () => Promise<boolean>, attempts = 1200, pause = 25) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (await check()) return
    await delay(pause)
  }
  throw new Error('等待条件超时')
}

async function createNoReplyFixture() {
  const directory = await mkdtemp(join(tmpdir(), 'orca-dingtalk-no-reply-'))
  const binary = join(directory, 'fixture')
  const source = `#!${process.execPath}
const fs = require('node:fs')
const args = process.argv.slice(2)
const value = flag => { const index = args.indexOf(flag); return index >= 0 ? args[index + 1] : '' }
const output = result => console.log(JSON.stringify({ ok: true, result }))
const readStdin = callback => {
  let text = ''
  process.stdin.on('data', chunk => text += chunk)
  process.stdin.on('end', () => callback(text))
}
const file = suffix => __filename + '.' + suffix
const append = (suffix, item) => fs.appendFileSync(file(suffix), JSON.stringify(item) + '\\n')
const answerText = () => { try { return fs.readFileSync(file('answer'), 'utf8') } catch { return '普通回复' } }
if (args.includes('+listen-im') || (args.includes('event') && args.includes('consume'))) {
  append('listeners', args)
  console.error('[event] ready event_key=fixture')
  let processed = 0
  const timer = setInterval(() => {
    if (!fs.existsSync(file('inbox'))) return
    const lines = fs.readFileSync(file('inbox'), 'utf8').split('\\n').filter(Boolean)
    for (; processed < lines.length; processed += 1) console.log(lines[processed])
  }, 20)
  const stop = () => { clearInterval(timer); process.exit(0) }
  process.on('SIGTERM', stop)
} else if (args.includes('+messages-reply')) {
  readStdin(text => {
    append('reply', { args, text })
    output({ deliveryStatus: 'DELIVERED', openMessageId: 'reply-1' })
  })
} else if (args.includes('+messages-add-emoji')) {
  append('ack', { args })
  output({ ok: true })
} else if (args.includes('orchestration') && args.includes('send')) {
  readStdin(text => {
    append('send', { args, text })
    const requestId = 'nr-request-' + Date.now() + '-' + Math.random().toString(16).slice(2, 6)
    fs.appendFileSync(file('requests'), requestId + '\\n')
    output({ message: { id: requestId, to_handle: 'orca_session_id:nr-chat' } })
  })
} else if (args.includes('agent') && args.includes('show')) {
  output({ state: 'idle' })
} else if (args.includes('agent') && args.includes('read')) {
  let requestId = 'nr-request'
  try {
    const lines = fs.readFileSync(file('requests'), 'utf8').trim().split('\\n')
    requestId = lines[lines.length - 1] || requestId
  } catch {}
  output({
    orcaSessionId: 'nr-chat', state: 'done', limited: false,
    entries: [
      { kind: 'message', role: 'user', text: 'question [Reply: msg ' + requestId + ']' },
      { kind: 'message', role: 'assistant', text: answerText() }
    ]
  })
} else if (args.includes('chat') && args.includes('rename')) {
  output({ renamed: true })
} else if (args.includes('get-self')) {
  output([])
} else if (args.includes('+my-groups')) {
  output({ groups: [{ conversationId: 'cid', name: '测试群' }] })
} else if (args.includes('list-all-conversations')) {
  output({ conversationList: [] })
} else if (args.includes('profile') && args.includes('list')) {
  output({ profiles: [{ profile: 'corp:user', corpName: '测试公司', userName: 'Alice' }] })
} else if (args.includes('bot') && args.includes('list')) {
  output({ bots: [{ name: 'NoReplyBot' }] })
} else {
  process.exit(1)
}
`
  await writeFile(binary, source)
  await chmod(binary, 0o700)
  return { directory, binary }
}

function rule(overrides: Record<string, unknown> = {}) {
  return {
    id: 'auto', name: '自动规则', enabled: true, kind: 'group', targets: ['cid'],
    bot: 'NoReplyBot', prefix: '#ai ', allowedSenders: '', mode: 'auto',
    sessionMode: 'continuous', matchMode: 'contains', replyPrompt: '', ...overrides
  }
}

function config(binary: string, rules: any[], extra: Record<string, unknown> = {}) {
  return { profile: 'corp:user', dwsPath: binary, orcaPath: binary, timeoutSeconds: 30, rules, ...extra }
}

async function emit(binary: string, event: Record<string, unknown>) {
  await writeFile(binary + '.inbox',
    JSON.stringify({
      type: 'user_im_message_receive_group', conversation_id: 'cid',
      sender_open_dingtalk_id: 'alice', sender: 'Alice', ...event
    }) + '\n',
    { flag: 'a' })
}

async function setAnswer(binary: string, answer: string) {
  await writeFile(binary + '.answer', answer)
}

async function fileText(path: string) {
  try { return await readFile(path, 'utf8') } catch { return '' }
}

async function startReady(worker: any) {
  await worker.request('bridge.start')
  await waitUntil(async () => {
    const state: any = await worker.request('bridge.state')
    return state.running && Object.values(state.listeners || {}).some(value => value === 'ready')
  })
}

async function waitJob(worker: any, messageId: string, status: string) {
  let job: any = null
  await waitUntil(async () => {
    const state: any = await worker.request('bridge.state')
    job = state.jobs.find((item: any) => item.message === messageId)
    return job?.status === status
  })
  return job
}

function sessionKeyFor(job: { profile: string; ruleId: string; bot: string; conversation: string; sender: string }, simulated = false) {
  const parts = [job.profile, job.ruleId, job.bot, job.conversation, job.sender]
  if (simulated) parts.push('simulated')
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

function storedState(host: any) {
  return host.data().storage['state.v2'] || {}
}

test('NO_REPLY skip keeps auto quota, leaves sessions/pools clean and retries into forced review', async () => {
  const { directory, binary } = await createNoReplyFixture()
  await setAnswer(binary, '[[NO_REPLY]] 开发启动通知')
  const host = mockHost({ storage: {
    config: config(binary, [rule()], { autoDailyLimit: 1, autoCooldownSeconds: 0, autoAckReaction: true })
  } })
  const worker = await mountWorker(main, { host })
  try {
    await startReady(worker)
    await emit(binary, { message_id: 'skip-auto-1', content: '#ai 这是一个纯进度通知' })
    const skipped = await waitJob(worker, 'skip-auto-1', 'skipped')
    assert.equal(skipped.skipReason, '开发启动通知')
    assert.equal(skipped.answer, '')
    assert.equal(skipped.auto, undefined)
    assert.equal(skipped.hasSession, false)
    assert.equal(skipped.sessionMapped, false)
    assert.equal('sessionChat' in skipped, false)
    assert.equal(await fileText(binary + '.reply'), '', 'skipped 不得回复钉钉')
    assert.notEqual(await fileText(binary + '.ack'), '', '保留现有入队即贴收到表情的行为')

    const state: any = await worker.request('bridge.state')
    assert.equal(state.autoUsageToday, 0, 'skipped 不计入自动发送限额')
    assert.equal(state.counts.review, 0)
    assert.ok(state.diagnostics.some((entry: any) =>
      entry.messageId === 'skip-auto-1' && entry.reason.includes('Bot 判定无需回复：开发启动通知')))
    const key = sessionKeyFor({ profile: 'corp:user', ruleId: 'auto', bot: 'NoReplyBot', conversation: 'cid', sender: 'alice' })
    assert.equal(storedState(host).sessions?.[key], undefined, 'skipped 不写 continuous 会话映射')

    await setAnswer(binary, '正常排查回复')
    await worker.request('bridge.retryJob', { id: skipped.id })
    const retried = await waitJob(worker, 'skip-auto-1', 'review')
    assert.equal(retried.auto, undefined)
    assert.equal(retried.manualTrigger, true)
    assert.match(retried.reviewNote, /重新生成/)
    assert.match(retried.reviewNote, /待审核/)
    assert.equal(retried.answer, '正常排查回复')
    await delay(120)
    assert.equal(await fileText(binary + '.reply'), '', '自动规则重试 skipped 后必须强制待审核，不能自动发送')
  } finally {
    await worker.deactivate()
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('skipped topic job leaves session pool untouched and skipped reply is excluded from send', async () => {
  const { directory, binary } = await createNoReplyFixture()
  await setAnswer(binary, '[[NO_REPLY]] 已验证通过')
  const host = mockHost({ storage: {
    config: config(binary, [rule({ id: 'topic', sessionMode: 'topic' })])
  } })
  const worker = await mountWorker(main, { host })
  try {
    await startReady(worker)
    await emit(binary, { message_id: 'skip-topic-1', content: '#ai 这个问题已验证通过' })
    const skipped = await waitJob(worker, 'skip-topic-1', 'skipped')
    assert.equal(skipped.skipReason, '已验证通过')
    const key = sessionKeyFor({ profile: 'corp:user', ruleId: 'topic', bot: 'NoReplyBot', conversation: 'cid', sender: 'alice' })
    const stored = storedState(host)
    assert.equal((stored.sessionPools?.[key] || []).length, 0, 'skipped 不写入 topic session pool')
    assert.equal(stored.sessions?.[key], undefined)
    assert.equal(await fileText(binary + '.reply'), '')
  } finally {
    await worker.deactivate()
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('leaked NO_REPLY marker turns into review, blocks approve and never sends', async () => {
  const { directory, binary } = await createNoReplyFixture()
  await setAnswer(binary, '【结论】看起来正常\n[[NO_REPLY]]')
  const host = mockHost({ storage: { config: config(binary, [rule()]) } })
  const worker = await mountWorker(main, { host })
  try {
    await startReady(worker)
    await emit(binary, { message_id: 'leak-1', content: '#ai 这个问题需要排查' })
    const job = await waitJob(worker, 'leak-1', 'review')
    assert.equal(job.status, 'review')
    assert.equal(job.auto, undefined)
    assert.match(job.reviewNote, /\[\[NO_REPLY\]\]/)
    assert.equal((await worker.request('bridge.state') as any).autoUsageToday, 0)
    assert.equal(await fileText(binary + '.reply'), '', '泄露标记的回复不能自动发送')

    assert.rejects(
      worker.request('bridge.approve', { id: job.id, answer: job.answer }),
      /NO_REPLY/
    )
    await delay(100)
    assert.equal(await fileText(binary + '.reply'), '', 'approve 同样必须拦截含 NO_REPLY 标记的正文')
    const after: any = await worker.request('bridge.state')
    assert.equal(after.jobs.find((item: any) => item.id === job.id)?.status, 'review')

    await worker.request('bridge.approve', { id: job.id, answer: '清理标记后的回复' })
    await delay(100)
    assert.match(await fileText(binary + '.reply'), /清理标记后的回复/, '删除标记后可正常发送')
  } finally {
    await worker.deactivate()
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('manual trigger and simulation report the NO_REPLY skip reason and do not send', async () => {
  const { directory, binary } = await createNoReplyFixture()
  await setAnswer(binary, '[[NO_REPLY]] 寒暄无需处理')
  const host = mockHost({ storage: {
    config: config(binary, [
      rule({ id: 'manual', name: '手动规则', prefix: '#ai ' }),
      rule({ id: 'sim', name: '模拟规则', prefix: '看下', sessionMode: 'topic' })
    ])
  } })
  const worker = await mountWorker(main, { host })
  try {
    await startReady(worker)
    await emit(binary, { message_id: 'manual-skip-1', content: '没有前缀 寒暄' })
    let diagnostic: any = null
    await waitUntil(async () => {
      const state: any = await worker.request('bridge.state')
      diagnostic = (state.diagnostics || []).find((entry: any) => entry.messageId === 'manual-skip-1' && entry.triggerable === true)
      return Boolean(diagnostic)
    })
    await worker.request('bridge.stop')
    await worker.request('bridge.triggerDiagnostic', { id: diagnostic.id, ruleId: 'manual' })
    const manualJob = await waitJob(worker, 'manual-skip-1', 'skipped')
    assert.equal(manualJob.skipReason, '寒暄无需处理')
    assert.equal(manualJob.manualTrigger, true)
    const manualState: any = await worker.request('bridge.state')
    assert.match(manualState.notice, /手动触发结果：Bot 判定无需回复（寒暄无需处理）/)
    assert.equal(await fileText(binary + '.reply'), '')
    assert.equal(await fileText(binary + '.ack'), '', '手动触发仍不贴表情')

    await worker.request('bridge.simulate', { ruleId: 'sim', content: '看下 模拟通知' })
    let simJob: any = null
    await waitUntil(async () => {
      const state: any = await worker.request('bridge.state')
      simJob = state.jobs.find((item: any) => item.simulated === true)
      return simJob?.status === 'skipped'
    })
    assert.equal(simJob.skipReason, '寒暄无需处理')
    const simState: any = await worker.request('bridge.state')
    assert.match(simState.notice, /模拟结果：Bot 判定无需回复（寒暄无需处理）/)
    const key = sessionKeyFor({ profile: 'corp:user', ruleId: 'sim', bot: 'NoReplyBot', conversation: 'sim-group-sim', sender: 'sim-sender-sim' }, true)
    assert.equal((storedState(host).sessionPools?.[key] || []).length, 0, '模拟 skip 不污染 topic session pool')
  } finally {
    await worker.deactivate()
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('excludeWords filters pure notification at intake but allows mixed bug report through', async () => {
  const { directory, binary } = await createNoReplyFixture()
  await setAnswer(binary, '正常排查回复')
  const host = mockHost({ storage: {
    config: config(binary, [
      rule({
        name: '测试反馈 · Bug 排查', mode: 'review', prefix: 'bug, 问题, 报错',
        excludeWords: '测试用例已上传、可开始开发, 已验证通过'
      })
    ])
  } })
  const worker = await mountWorker(main, { host })
  try {
    await startReady(worker)
    await emit(binary, {
      message_id: 'excluded-1',
      content: 'http://192.168.16.239:8080/browse/DHRVI-1978\n测试用例已上传、可开始开发'
    })
    await waitUntil(async () => {
      const state: any = await worker.request('bridge.state')
      return state.diagnostics.some((entry: any) => entry.messageId === 'excluded-1')
    })
    let state: any = await worker.request('bridge.state')
    assert.equal(state.jobs.some((job: any) => job.message === 'excluded-1'), false)
    assert.ok(state.diagnostics.some((entry: any) =>
      entry.messageId === 'excluded-1' && entry.reason.includes('命中排除词：测试用例已上传、可开始开发')))
    assert.equal(await fileText(binary + '.send'), '', '被排除的纯通知不调用 Bot')

    await emit(binary, {
      message_id: 'mixed-1',
      content: 'http://192.168.16.239:8080/browse/DHRVI-1978\n测试用例已上传、可开始开发，但保存报错'
    })
    const mixedJob = await waitJob(worker, 'mixed-1', 'review')
    assert.match(mixedJob.question, /但保存报错/)
    assert.notEqual(await fileText(binary + '.send'), '', '混合真实故障仍交给 Bot')
  } finally {
    await worker.deactivate()
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})
