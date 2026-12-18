import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import * as main from './worker'

async function waitUntil(check: () => Promise<boolean>, attempts = 1600, pause = 25) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (await check()) return
    await delay(pause)
  }
  throw new Error('等待条件超时')
}

async function createFeatureFixture() {
  const directory = await mkdtemp(join(tmpdir(), 'orca-dingtalk-features-'))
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
if (args.includes('+listen-im') || (args.includes('event') && args.includes('consume'))) {
  fs.appendFileSync(file('listeners'), JSON.stringify(args) + '\\n')
  console.error('[event] ready event_key=fixture')
  let processed = 0
  const timer = setInterval(() => {
    if (fs.existsSync(file('crash-once'))) {
      try { fs.unlinkSync(file('crash-once')) } catch {}
      process.exit(2)
    }
    if (!fs.existsSync(file('inbox'))) return
    const lines = fs.readFileSync(file('inbox'), 'utf8').split('\\n').filter(Boolean)
    for (; processed < lines.length; processed += 1) console.log(lines[processed])
  }, 25)
  const stop = () => {
    clearInterval(timer)
    fs.appendFileSync(file('exits'), JSON.stringify(args) + '\\n')
    process.exit(0)
  }
  process.on('SIGTERM', stop)
} else if (args.includes('+messages-reply')) {
  readStdin(text => {
    fs.appendFileSync(file('reply'), JSON.stringify({ args, text }) + '\\n')
    output({ deliveryStatus: 'DELIVERED', openMessageId: 'reply' })
  })
} else if (args.includes('+messages-add-emoji')) {
  fs.appendFileSync(file('ack'), JSON.stringify(args) + '\\n')
  output({ ok: true })
} else if (args.includes('orchestration') && args.includes('send')) {
  readStdin(text => {
    fs.appendFileSync(file('send'), JSON.stringify({ args, text }) + '\\n')
    if (fs.existsSync(file('fail-bot'))) {
      console.error(JSON.stringify({ ok: false, error: { message: 'auth failed token=SUPERSECRET123456' } }))
      process.exit(1)
    }
    const requestId = 'request-' + Date.now() + '-' + Math.random().toString(16).slice(2, 6)
    fs.appendFileSync(file('requests'), requestId + '\\n')
    let delayMs = 10
    try {
      const parsed = Number(fs.readFileSync(file('delay'), 'utf8'))
      if (Number.isFinite(parsed)) delayMs = parsed
    } catch {}
    setTimeout(() => output({ message: { id: requestId, to_handle: 'orca_session_id:chat-1' } }), delayMs)
  })
} else if (args.includes('agent') && args.includes('read')) {
  let answer = 'fixture answer'
  try { answer = fs.readFileSync(file('answer'), 'utf8') } catch {}
  let requestId = 'request'
  try {
    const lines = fs.readFileSync(file('requests'), 'utf8').trim().split('\\n')
    requestId = lines[lines.length - 1] || requestId
  } catch {}
  const entries = [
    { kind: 'message', role: 'user', text: 'question [Reply: msg ' + requestId + ']' }
  ]
  if (fs.existsSync(file('transcript-error'))) entries.push({ kind: 'error', text: "Codex couldn't finish this response. Open Details for more information." })
  else entries.push({ kind: 'message', role: 'assistant', text: answer })
  output({
    orcaSessionId: 'chat-1', state: 'done', limited: false,
    entries
  })
} else if (args.includes('profile') && args.includes('list')) {
  if (fs.existsSync(file('expired'))) {
    output({ profiles: [{ profile: 'corp:user', corpName: '测试公司', userName: 'Alice', status: 'expired', refreshExpAt: '2020-01-01T00:00:00Z' }] })
  } else {
    output({ profiles: [{ profile: 'corp:user', corpName: '测试公司', userName: 'Alice', status: 'active', refreshExpAt: '2099-01-01T00:00:00Z' }] })
  }
} else if (args.includes('bot') && args.includes('chats') && args.includes('open')) {
  fs.appendFileSync(file('open'), JSON.stringify(args) + '\\n')
  output({ opened: true })
} else if (args.includes('bot') && args.includes('list')) {
  output({ bots: [{ name: 'FakeBot' }] })
} else if (args.includes('+my-groups')) {
  output({ groups: [{ conversationId: 'cid', name: '测试群' }] })
} else if (args.includes('list-all-conversations')) {
  output({ conversationList: [] })
} else if (args.includes('+friend-list')) {
  output({ friends: [] })
} else if (args.includes('get-self')) {
  output([])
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
    id: 'one', name: '自动规则', enabled: true, kind: 'group', targets: ['cid'],
    bot: 'FakeBot', prefix: '#ai ', allowedSenders: '', mode: 'auto',
    sessionMode: 'single', replyPrompt: '', ...overrides
  }
}

function baseConfig(binary: string, rules: any[], extra: Record<string, unknown> = {}) {
  return {
    profile: 'corp:user', dwsPath: binary, orcaPath: binary, timeoutSeconds: 30, rules, ...extra
  }
}

async function emit(binary: string, event: Record<string, unknown>) {
  await writeFile(binary + '.inbox',
    JSON.stringify({ type: 'user_im_message_receive_group', conversation_id: 'cid', sender_open_dingtalk_id: 'alice', sender: 'Alice', ...event }) + '\n',
    { flag: 'a' })
}

test('auto replies honor cooldown and daily limit, notify toggle, diagnostics and prompt-only hot updates', async () => {
  const { directory, binary } = await createFeatureFixture()
  const host = mockHost({ storage: { config: baseConfig(binary, [rule()], {
    autoCooldownSeconds: 60, autoDailyLimit: 0
  }) } })
  const worker = await mountWorker(main, { host })
  try {
    await worker.request('bridge.start')
    await waitUntil(async () => {
      const state: any = await worker.request('bridge.state')
      return state.running && state.listeners.one === 'ready'
    })
    await emit(binary, { message_id: 'msg-1', content: '#ai 第一次' })
    await waitUntil(async () => {
      const state: any = await worker.request('bridge.state')
      return state.jobs.some((job: any) => job.message === 'msg-1' && job.status === 'sent')
    })
    await emit(binary, { message_id: 'msg-2', content: '#ai 冷却中' })
    let state: any
    await waitUntil(async () => {
      state = await worker.request('bridge.state')
      const job = state.jobs.find((item: any) => item.message === 'msg-2')
      return job?.status === 'review' && job.autoHeld === 'cooldown'
    })
    const firstReplies = (await readFile(binary + '.reply', 'utf8')).trim().split('\n')
    assert.equal(firstReplies.length, 1, 'cooldown message is not auto-replied')
    assert.equal((await readFile(binary + '.send', 'utf8')).trim().split('\n').length, 2, 'both messages still get a Bot draft')
    assert.ok(host.calls.some(call => call.method === 'notifications.show' &&
      String((call.params as any)?.title).includes('待审核')), 'cooldown handoff notifies review')

    const tuned = await worker.request('bridge.save', {
      ...state.config, autoCooldownSeconds: 0, autoDailyLimit: 1
    }) as any
    assert.match(tuned.notice, /热更新，无需重启/)
    assert.equal((await readFile(binary + '.listeners', 'utf8')).trim().split('\n').length, 1, 'prompt/settings-only save keeps listener')
    await emit(binary, { message_id: 'msg-3', content: '#ai 超过上限' })
    await waitUntil(async () => {
      const current: any = await worker.request('bridge.state')
      const job = current.jobs.find((item: any) => item.message === 'msg-3')
      return job?.status === 'review' && job.autoHeld === 'daily-limit'
    })
    const diagnostics: any[] = (await worker.request('bridge.state') as any).diagnostics
    assert.ok(diagnostics.some(entry => entry.reason.includes('冷却')))
    assert.ok(diagnostics.some(entry => entry.reason.includes('每日')))
    await emit(binary, { message_id: 'msg-ignored', content: '没有前缀' })
    await waitUntil(async () => {
      const current: any = await worker.request('bridge.state')
      return (current.diagnostics || []).some((entry: any) => entry.reason.includes('触发前缀'))
    })

    const quiet = await worker.request('bridge.save', {
      ...tuned.config, notifyReview: false, autoDailyLimit: 0, rules: [{ ...tuned.config.rules[0], mode: 'review', name: '人工规则' }]
    }) as any
    const notificationsBefore = host.calls.filter(call => call.method === 'notifications.show').length
    await emit(binary, { message_id: 'msg-4', content: '#ai 人工审核' })
    await waitUntil(async () => {
      const current: any = await worker.request('bridge.state')
      return current.jobs.some((job: any) => job.message === 'msg-4' && job.status === 'review')
    })
    await delay(80)
    assert.equal(host.calls.filter(call => call.method === 'notifications.show').length, notificationsBefore, 'review notification toggle disables desktop notices')
    assert.equal((await readFile(binary + '.listeners', 'utf8')).trim().split('\n').length, 1, 'no restarts for metadata edits')
    assert.equal(quiet.running, true)
  } finally {
    await worker.deactivate()
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('exec mode runs the Bot and finishes as executed without sending anything to DingTalk', async () => {
  const { directory, binary } = await createFeatureFixture()
  const host = mockHost({ storage: { config: baseConfig(binary, [rule({ mode: 'exec', name: '仅执行规则' })]) } })
  const worker = await mountWorker(main, { host })
  try {
    await worker.request('bridge.start')
    await waitUntil(async () => {
      const state: any = await worker.request('bridge.state')
      return state.running && state.listeners.one === 'ready'
    })
    await emit(binary, { message_id: 'msg-exec', content: '#ai 只执行不回钉钉' })
    let state: any
    await waitUntil(async () => {
      state = await worker.request('bridge.state')
      const job = state.jobs.find((item: any) => item.message === 'msg-exec')
      return job?.status === 'executed'
    })
    const job = state.jobs.find((item: any) => item.message === 'msg-exec')
    assert.equal(job.execOnly, true)
    assert.equal(job.answer, 'fixture answer')
    assert.match(state.notice, /不回钉钉/)
    assert.equal(state.counts.review, 0)
    assert.equal(state.counts.unknown, 0)
    assert.equal(state.counts.active, 0)
    assert.equal(await readFile(binary + '.reply', 'utf8').catch(() => ''), '', 'exec mode never sends a DingTalk reply')
    assert.ok(!host.calls.some(call => call.method === 'notifications.show' && String((call.params as any)?.title).includes('待审核')), 'exec mode does not create review notifications')
    const sends = (await readFile(binary + '.send', 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    assert.match(sends[0].text, /仅执行模式，不回钉钉/)
    assert.match(sends[0].text, /不会发回钉钉/)
    assert.ok(!sends[0].text.includes('交给你确认发送'), 'exec prompt must not tell the Bot its reply will be sent to DingTalk')

    await emit(binary, { message_id: 'msg-exec-media', content: '#ai 含失败截图的仅执行任务 [图片消息](mediaId=@img-fail)' })
    await waitUntil(async () => {
      const current: any = await worker.request('bridge.state')
      return current.jobs.some((item: any) => item.message === 'msg-exec-media' && item.status === 'executed')
    })
    const sendsAfterMedia = (await readFile(binary + '.send', 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    const mediaSend = sendsAfterMedia.find(item => item.text.includes('含失败截图的仅执行任务'))
    assert.ok(mediaSend, 'exec media message should be sent to Bot')
    assert.match(mediaSend.text, /不要要求钉钉发送人回复/)
    assert.ok(!mediaSend.text.includes('请对方重新发送'), 'exec media-error note must not ask DingTalk sender to resend')

    await worker.request('bridge.simulate', { ruleId: 'one', content: '#ai 本地模拟仅执行' })
    let simState: any
    await waitUntil(async () => {
      simState = await worker.request('bridge.state')
      const simJob = simState.jobs.find((item: any) => item.simulated === true)
      return simJob?.status === 'review'
    })
    const simJob = simState.jobs.find((item: any) => item.simulated === true)
    assert.equal(simJob.execOnly, true)
    const approved: any = await worker.request('bridge.approve', { id: simJob.id, answer: simJob.answer })
    assert.equal(approved.jobs.find((item: any) => item.id === simJob.id)?.status, 'simulated')
    assert.equal(await readFile(binary + '.reply', 'utf8').catch(() => ''), '', 'simulated exec approval never sends to DingTalk')
  } finally {
    await worker.deactivate()
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('hot-switching rule mode preserves execOnly authority and syncs execOnly on exec recovery', async () => {
  const { directory, binary } = await createFeatureFixture()
  const host = mockHost({ storage: { config: baseConfig(binary, [rule({ mode: 'exec', name: '仅执行规则' })]) } })
  const worker = await mountWorker(main, { host })
  try {
    await worker.request('bridge.start')
    await waitUntil(async () => {
      const state: any = await worker.request('bridge.state')
      return state.running && state.listeners.one === 'ready'
    })
    await writeFile(binary + '.delay', '2500')
    await emit(binary, { message_id: 'msg-blocker', sender_open_dingtalk_id: 'bob', sender: 'Bob', content: '#ai 第一条占位任务' })
    await delay(150)
    await emit(binary, { message_id: 'msg-queued-exec', sender_open_dingtalk_id: 'alice', sender: 'Alice', content: '#ai 第二条排队中的仅执行任务' })
    let queuedState: any
    await waitUntil(async () => {
      queuedState = await worker.request('bridge.state')
      return queuedState.jobs.some((item: any) => item.message === 'msg-blocker' && item.status === 'working') &&
        queuedState.jobs.some((item: any) => item.message === 'msg-queued-exec' && item.status === 'queued')
    })
    await worker.request('bridge.save', {
      ...queuedState.config,
      rules: [{ ...queuedState.config.rules[0], mode: 'auto' }]
    })
    await writeFile(binary + '.delay', '10')
    let doneState: any
    await waitUntil(async () => {
      doneState = await worker.request('bridge.state')
      const job = doneState.jobs.find((item: any) => item.message === 'msg-queued-exec')
      return job?.status === 'executed'
    })
    const queuedExecJob = doneState.jobs.find((item: any) => item.message === 'msg-queued-exec')
    assert.equal(queuedExecJob.execOnly, true)
    assert.equal(queuedExecJob.auto, undefined)
    assert.equal(await readFile(binary + '.reply', 'utf8').catch(() => ''), '', 'exec job queued before hot-save to auto must never send to DingTalk')
  } finally {
    await worker.deactivate()
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('autoStart restores listeners and an unexpected listener exit reconnects with backoff', async () => {
  const { directory, binary } = await createFeatureFixture()
  const host = mockHost({ storage: { config: baseConfig(binary, [rule({ mode: 'review' })], { autoStart: true }) } })
  const worker = await mountWorker(main, { host })
  try {
    await waitUntil(async () => {
      const state: any = await worker.request('bridge.state')
      return state.running && state.listeners.one === 'ready'
    })
    assert.equal((await readFile(binary + '.listeners', 'utf8')).trim().split('\n').length, 1)
    await writeFile(binary + '.crash-once', '1')
    await waitUntil(async () => {
      const state: any = await worker.request('bridge.state')
      return state.listeners.one === 'reconnecting' && /自动重连/.test(state.notice)
    })
    await waitUntil(async () => {
      const state: any = await worker.request('bridge.state')
      const calls = (await readFile(binary + '.listeners', 'utf8')).trim().split('\n')
      return state.running && state.listeners.one === 'ready' && calls.length === 2
    }, 300, 25)
    assert.match((await worker.request('bridge.state') as any).notice, /监听已连接/)
  } finally {
    await worker.deactivate()
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('cancel keeps listener running, retry regenerates answers, openChat targets the bot chat and errors are sanitized', async () => {
  const { directory, binary } = await createFeatureFixture()
  const host = mockHost({ storage: { config: baseConfig(binary, [rule({ mode: 'review', sessionMode: 'continuous' })]) } })
  const worker = await mountWorker(main, { host })
  try {
    await worker.request('bridge.start')
    await waitUntil(async () => {
      const state: any = await worker.request('bridge.state')
      return state.running && state.listeners.one === 'ready'
    })
    await writeFile(binary + '.delay', '1500')
    await emit(binary, { message_id: 'msg-cancel-working', content: '#ai 处理中取消' })
    let working: any
    await waitUntil(async () => {
      working = await worker.request('bridge.state')
      return working.jobs.some((job: any) => job.message === 'msg-cancel-working' && job.status === 'working')
    })
    const workingJob = working.jobs.find((job: any) => job.message === 'msg-cancel-working')
    const cancelled = await worker.request('bridge.cancelJob', { id: workingJob.id }) as any
    assert.equal(cancelled.jobs.find((job: any) => job.id === workingJob.id).status, 'cancelled')
    assert.equal(cancelled.running, true, 'cancelling a task does not stop listeners')
    assert.equal(cancelled.listeners.one, 'ready')

    await writeFile(binary + '.delay', '10')
    await emit(binary, { message_id: 'msg-retry', content: '#ai 需要重试' })
    let review: any
    await waitUntil(async () => {
      review = await worker.request('bridge.state')
      const job = review.jobs.find((item: any) => item.message === 'msg-retry')
      return job?.status === 'review' && job.answer === 'fixture answer'
    })
    const reviewJob = review.jobs.find((job: any) => job.message === 'msg-retry')
    assert.equal(reviewJob.sessionChat, 'chat-1')
    const sendsBeforeRetry = (await readFile(binary + '.send', 'utf8')).trim().split('\n').length
    await writeFile(binary + '.answer', '新的回答')
    const retried = await worker.request('bridge.retryJob', { id: reviewJob.id }) as any
    assert.ok(['queued', 'working', 'review'].includes(retried.jobs.find((job: any) => job.id === reviewJob.id).status))
    await waitUntil(async () => {
      const state: any = await worker.request('bridge.state')
      const job = state.jobs.find((item: any) => item.id === reviewJob.id)
      return job?.status === 'review' && job.answer === '新的回答'
    })
    assert.equal((await readFile(binary + '.send', 'utf8')).trim().split('\n').length, sendsBeforeRetry + 1)

    const opened = await worker.request('bridge.openChat', { jobId: reviewJob.id }) as any
    assert.match(opened.notice, /已在 Orca 中打开会话/)
    const openArgs = JSON.parse((await readFile(binary + '.open', 'utf8')).trim().split('\n').at(-1))
    assert.equal(openArgs[openArgs.indexOf('open') + 1], 'chat-1')
    assert.ok(!openArgs.includes('orca_session_id:chat-1'))
    assert.equal(openArgs[openArgs.indexOf('--bot') + 1], 'FakeBot')

    await writeFile(binary + '.transcript-error', '1')
    await emit(binary, { message_id: 'msg-bot-error', content: '#ai 回复失败' })
    await waitUntil(async () => {
      const state: any = await worker.request('bridge.state')
      const job = state.jobs.find((item: any) => item.message === 'msg-bot-error')
      return job?.status === 'unknown' && Boolean(job.error)
    })
    const botErrorState: any = await worker.request('bridge.state')
    const botErrorJob = botErrorState.jobs.find((item: any) => item.message === 'msg-bot-error')
    assert.equal(botErrorJob.errorStage, 'response')
    assert.match(botErrorJob.error, /Orca Bot 回复失败/)
    await rm(binary + '.transcript-error', { force: true })
    await worker.request('bridge.dismissUnknown', { id: botErrorJob.id })

    await writeFile(binary + '.fail-bot', '1')
    await emit(binary, { message_id: 'msg-fail', content: '#ai 会失败' })
    await waitUntil(async () => {
      const state: any = await worker.request('bridge.state')
      const job = state.jobs.find((item: any) => item.message === 'msg-fail')
      return job?.status === 'unknown' && Boolean(job.error)
    })
    const failed: any = await worker.request('bridge.state')
    const failedJob = failed.jobs.find((job: any) => job.message === 'msg-fail')
    assert.equal(failedJob.errorStage, 'bot')
    assert.match(failedJob.error, /Bot 调用失败/)
    assert.ok(!failedJob.error.includes('SUPERSECRET123456'), 'error text is sanitized')
    assert.ok(failedJob.error.includes('已隐藏'))
  } finally {
    await worker.deactivate()
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('direct scope uses the o2o consume listener and regex triggers keep full text', async () => {
  const { directory, binary } = await createFeatureFixture()
  const host = mockHost({ storage: { config: baseConfig(binary, [
    rule({ id: 'direct', name: '指定单聊正则', kind: 'direct', targets: ['alice'], matchMode: 'regex', prefix: '\\bbug\\d*', mode: 'review' })
  ]) } })
  const worker = await mountWorker(main, { host })
  try {
    await worker.request('bridge.start')
    await waitUntil(async () => {
      const state: any = await worker.request('bridge.state')
      return state.running && state.listeners.direct === 'ready'
    })
    const listenerArgs = JSON.parse((await readFile(binary + '.listeners', 'utf8')).trim().split('\n')[0]) as string[]
    assert.equal(listenerArgs[listenerArgs.indexOf('event') + 1], 'consume')
    assert.ok(listenerArgs.includes('user_im_message_receive_o2o'))
    assert.equal(listenerArgs[listenerArgs.indexOf('--open-dingtalk-id') + 1], 'alice')
    assert.ok(listenerArgs.includes('--flatten'))
    assert.equal(listenerArgs[listenerArgs.indexOf('--format') + 1], 'ndjson')

    await emit(binary, {
      type: 'user_im_message_receive_o2o', message_id: 'msg-direct-1',
      conversation_id: 'direct-alice', sender_open_dingtalk_id: 'alice',
      content: 'bug1789 咱们做的只留5个选项'
    })
    await waitUntil(async () => {
      const state: any = await worker.request('bridge.state')
      return state.jobs.some((job: any) => job.message === 'msg-direct-1' && job.status === 'review')
    })
    const state: any = await worker.request('bridge.state')
    const job = state.jobs.find((item: any) => item.message === 'msg-direct-1')
    assert.equal(job.question, 'bug1789 咱们做的只留5个选项')
    assert.equal(job.sender, 'alice')

    await emit(binary, { message_id: 'msg-direct-group', content: 'bug1789 群里消息' })
    await waitUntil(async () => {
      const current: any = await worker.request('bridge.state')
      return (current.diagnostics || []).some((entry: any) => entry.messageId === 'msg-direct-group')
    })
    await emit(binary, {
      type: 'user_im_message_receive_o2o', message_id: 'msg-direct-other', sender: 'Bob',
      conversation_id: 'direct-bob', sender_open_dingtalk_id: 'bob', content: 'bug1789 其他人'
    })
    await waitUntil(async () => {
      const current: any = await worker.request('bridge.state')
      return (current.diagnostics || []).some((entry: any) => entry.messageId === 'msg-direct-other')
    })
    const final: any = await worker.request('bridge.state')
    assert.equal(final.jobs.filter((item: any) => item.message.startsWith('msg-direct')).length, 1)
    assert.ok(final.diagnostics.some((entry: any) => entry.reason.includes('会话或发送人不在监听范围')))
  } finally {
    await worker.deactivate()
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('real-world dual rules: direct bug triage auto-replies while group release-list executes without DingTalk reply', async () => {
  const { directory, binary } = await createFeatureFixture()
  const host = mockHost({ storage: { config: baseConfig(binary, [
    rule({
      id: 'bug', name: '测试反馈 · Bug 排查', kind: 'direct', targets: ['tester-a', 'tester-b'],
      bot: 'BugBot', matchMode: 'contains', prefix: 'bug, 看下, 报错, DHRVI-',
      allowedSenders: '', mode: 'auto', sessionMode: 'continuous'
    }),
    rule({
      id: 'release', name: '周四发布 · 发版任务清单', kind: 'group', targets: ['cid-dev'],
      bot: 'ReleaseBot', matchMode: 'contains', prefix: '本周发版任务, 本周要发版任务',
      allowedSenders: 'sonia', mode: 'exec', sessionMode: 'single'
    })
  ]) } })
  const worker = await mountWorker(main, { host })
  try {
    await worker.request('bridge.start')
    await waitUntil(async () => {
      const state: any = await worker.request('bridge.state')
      return state.running && state.listeners.bug === 'ready' && state.listeners.release === 'ready'
    })
    const listeners = (await readFile(binary + '.listeners', 'utf8')).trim().split('\n').map(line => JSON.parse(line) as string[])
    assert.equal(listeners.length, 3, 'two o2o direct listeners plus one group listener')
    assert.equal(listeners.filter(args => args.includes('user_im_message_receive_o2o')).length, 2)
    assert.equal(listeners.filter(args => args.includes('+listen-im') && args.includes('cid-dev')).length, 1)

    // 1. Noise and out-of-scope events should be ignored cleanly
    await emit(binary, {
      type: 'user_im_message_receive_o2o', message_id: 'msg-mail-noise',
      conversation_id: 'dm-mail', sender_open_dingtalk_id: 'mail-helper', sender: '邮箱助手',
      content: 'JIRA bug 通知'
    })
    await emit(binary, {
      type: 'user_im_message_receive_group', message_id: 'msg-tester-in-group',
      conversation_id: 'cid-dev', sender_open_dingtalk_id: 'tester-b', sender: 'Tester B',
      content: 'bug1789 群里讨论一下'
    })
    await emit(binary, {
      type: 'user_im_message_receive_group', message_id: 'msg-other-release',
      conversation_id: 'cid-dev', sender_open_dingtalk_id: 'other-user', sender: 'Other',
      content: '本周发版任务：假冒消息'
    })

    // 2. Direct bug report: prior context + glued bug1789 merges via lookback and triggers auto reply + ack emoji
    await emit(binary, {
      type: 'user_im_message_receive_o2o', message_id: 'msg-bug-ctx',
      conversation_id: 'dm-tester-b', sender_open_dingtalk_id: 'tester-b', sender: 'Tester B',
      content: '绩效配置页面这边'
    })
    await emit(binary, {
      type: 'user_im_message_receive_o2o', message_id: 'msg-bug-1789',
      conversation_id: 'dm-tester-b', sender_open_dingtalk_id: 'tester-b', sender: 'Tester B',
      content: 'bug1789咱们做的只留5个选项'
    })

    // 3. Group release list from the release sender: executes without DingTalk reply or ack emoji
    await emit(binary, {
      type: 'user_im_message_receive_group', message_id: 'msg-release-list',
      conversation_id: 'cid-dev', sender_open_dingtalk_id: 'sonia', sender: 'Release Owner',
      content: '本周发版任务：\n1. DHRVI-2100 薪资导出'
    })

    await waitUntil(async () => {
      const state: any = await worker.request('bridge.state')
      const bugJob = state.jobs.find((job: any) => job.message === 'msg-bug-1789')
      const relJob = state.jobs.find((job: any) => job.message === 'msg-release-list')
      return bugJob?.status === 'sent' && relJob?.status === 'executed'
    })

    // 4. Subsequent unrelated group message after release job is flushed should be ignored by prefix
    await emit(binary, {
      type: 'user_im_message_receive_group', message_id: 'msg-sonia-other',
      conversation_id: 'cid-dev', sender_open_dingtalk_id: 'sonia', sender: 'Release Owner',
      content: '@Jacky Luo http://example.local/browse/OEII-47 这个任务你要合并下代码'
    })
    await waitUntil(async () => {
      const current: any = await worker.request('bridge.state')
      return (current.diagnostics || []).some((entry: any) => entry.messageId === 'msg-sonia-other')
    })

    const state: any = await worker.request('bridge.state')
    assert.equal(state.jobs.length, 2, 'only the two real matching messages create jobs')
    const bugJob = state.jobs.find((job: any) => job.message === 'msg-bug-1789')
    const relJob = state.jobs.find((job: any) => job.message === 'msg-release-list')
    assert.match(bugJob.question, /绩效配置页面这边/)
    assert.match(bugJob.question, /bug1789咱们做的只留5个选项/)
    assert.deepEqual(bugJob.sourceMessageIds, ['msg-bug-ctx', 'msg-bug-1789'])
    assert.equal(relJob.question, '本周发版任务：\n1. DHRVI-2100 薪资导出')
    assert.equal(relJob.execOnly, true)

    const replies = (await readFile(binary + '.reply', 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    assert.equal(replies.length, 1, 'only the auto bug rule sends a DingTalk reply')
    assert.ok(replies[0].args.includes('msg-bug-1789'))

    const acks = (await readFile(binary + '.ack', 'utf8')).trim().split('\n').map(line => JSON.parse(line) as string[])
    assert.equal(acks.length, 1, 'only the auto bug rule adds an ack reaction; exec rule never does')
    assert.ok(acks[0].includes('msg-bug-1789'))

    assert.ok(state.diagnostics.some((entry: any) => entry.messageId === 'msg-sonia-other' && entry.reason.includes('触发前缀')))
    assert.ok(state.diagnostics.some((entry: any) => entry.messageId === 'msg-other-release' && entry.reason.includes('白名单')))
    assert.ok(state.diagnostics.some((entry: any) => entry.messageId === 'msg-mail-noise' && entry.reason.includes('监听范围')))
  } finally {
    await worker.deactivate()
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('inspect surfaces expired DWS login state for the selected profile', async () => {
  const { directory, binary } = await createFeatureFixture()
  await writeFile(binary + '.expired', '1')
  const host = mockHost({ storage: { config: baseConfig(binary, []) } })
  const worker = await mountWorker(main, { host })
  try {
    const result: any = await worker.request('bridge.inspect', { profile: 'corp:user', fast: true })
    assert.equal(result.profiles[0].value, 'corp:user')
    assert.equal(result.profiles[0].auth, 'expired')
    assert.match(result.profiles[0].authMessage, /dws auth login/)
  } finally {
    await worker.deactivate()
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})
