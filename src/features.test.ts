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
if (args.includes('+listen-im')) {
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
    await rm(directory, { recursive: true, force: true })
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
    await rm(directory, { recursive: true, force: true })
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
    await rm(directory, { recursive: true, force: true })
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
    await rm(directory, { recursive: true, force: true })
  }
})
