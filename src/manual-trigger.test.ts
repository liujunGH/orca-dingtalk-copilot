import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { createHash } from 'node:crypto'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import * as main from './worker'

async function waitUntil(check: () => Promise<boolean>, attempts = 800, pause = 25) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (await check()) return
    await delay(pause)
  }
  throw new Error('等待条件超时')
}

async function createManualFixture() {
  const directory = await mkdtemp(join(tmpdir(), 'orca-dingtalk-manual-'))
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
if (args.includes('+listen-im') || (args.includes('event') && args.includes('consume'))) {
  append('listeners', args)
  console.error('[event] ready event_key=fixture')
  let processed = 0
  const timer = setInterval(() => {
    if (!fs.existsSync(file('inbox'))) return
    const lines = fs.readFileSync(file('inbox'), 'utf8').split('\\n').filter(Boolean)
    for (; processed < lines.length; processed += 1) console.log(lines[processed])
  }, 20)
  const stop = () => {
    clearInterval(timer)
    append('exits', args)
    process.exit(0)
  }
  process.on('SIGTERM', stop)
} else if (args.includes('+messages-reply')) {
  readStdin(text => {
    append('reply', { args, text })
    output({ deliveryStatus: 'DELIVERED', openMessageId: 'manual-reply' })
  })
} else if (args.includes('+messages-add-emoji')) {
  append('ack', { args })
  output({ ok: true })
} else if (args.includes('+messages-resource-download')) {
  fs.writeFileSync('manual-shot.png', 'fixture image')
  output({ file: 'manual-shot.png' })
} else if (args.includes('orchestration') && args.includes('send')) {
  readStdin(text => {
    append('send', { args, text })
    const requestId = 'manual-request-' + Date.now() + '-' + Math.random().toString(16).slice(2, 6)
    fs.appendFileSync(file('requests'), requestId + '\\n')
    let answer = 'manual fixture answer'
    try { answer = fs.readFileSync(file('answer'), 'utf8') } catch {}
    let delayMs = 10
    try {
      const parsed = Number(fs.readFileSync(file('delay'), 'utf8'))
      if (Number.isFinite(parsed)) delayMs = parsed
    } catch {}
    setTimeout(() => output({ message: { id: requestId, to_handle: 'orca_session_id:manual-chat' } }), delayMs)
  })
} else if (args.includes('agent') && args.includes('show')) {
  output({ state: 'idle' })
} else if (args.includes('agent') && args.includes('read')) {
  let answer = 'manual fixture answer'
  try { answer = fs.readFileSync(file('answer'), 'utf8') } catch {}
  let requestId = 'manual-request'
  try {
    const lines = fs.readFileSync(file('requests'), 'utf8').trim().split('\\n')
    requestId = lines[lines.length - 1] || requestId
  } catch {}
  output({
    orcaSessionId: 'manual-chat', state: 'done', limited: false,
    entries: [
      { kind: 'message', role: 'user', text: 'question [Reply: msg ' + requestId + ']' },
      { kind: 'message', role: 'assistant', text: answer }
    ]
  })
} else if (args.includes('chat') && args.includes('rename')) {
  output({ renamed: true })
} else if (args.includes('profile') && args.includes('list')) {
  output({ profiles: [{ profile: 'corp:user', corpName: '测试公司', userName: 'Alice' }] })
} else if (args.includes('bot') && args.includes('list')) {
  output({ bots: [{ name: 'ManualBot' }] })
} else if (args.includes('get-self')) {
  append('getself', args)
  let selfId = ''
  try { selfId = fs.readFileSync(file('self'), 'utf8').trim() } catch {}
  output(selfId ? [{ orgEmployeeModel: { openDingTalkId: selfId } }] : [])
} else if (args.includes('+my-groups')) {
  output({ groups: [{ conversationId: 'cid', name: '测试群' }] })
} else if (args.includes('list-all-conversations')) {
  output({ conversationList: [] })
} else if (args.includes('+friend-list')) {
  output({ friends: [] })
} else if (args.includes('plugin') && args.includes('open')) {
  output({ opened: true })
} else if (args.includes('bot') && args.includes('chats') && args.includes('open')) {
  output({ opened: true })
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
    bot: 'ManualBot', prefix: '#ai ', allowedSenders: '', mode: 'auto',
    sessionMode: 'continuous', replyPrompt: '', ...overrides
  }
}

function config(binary: string, rules: any[], extra: Record<string, unknown> = {}) {
  return {
    profile: 'corp:user', dwsPath: binary, orcaPath: binary, timeoutSeconds: 30, rules, ...extra
  }
}

async function emit(binary: string, event: Record<string, unknown>) {
  await writeFile(binary + '.inbox',
    JSON.stringify({
      type: 'user_im_message_receive_group',
      conversation_id: 'cid',
      sender_open_dingtalk_id: 'alice',
      sender: 'Alice',
      ...event
    }) + '\n',
    { flag: 'a' })
}

async function startReady(worker: any) {
  await worker.request('bridge.start')
  await waitUntil(async () => {
    const state: any = await worker.request('bridge.state')
    return state.running && Object.values(state.listeners || {}).some(value => value === 'ready')
  })
  return worker.request('bridge.state') as Promise<any>
}

async function waitDiagnostic(worker: any, messageId: string, predicate: (entry: any) => boolean = () => true) {
  let entry: any = null
  await waitUntil(async () => {
    const state: any = await worker.request('bridge.state')
    entry = (state.diagnostics || []).find((item: any) => item.messageId === messageId && predicate(item))
    return Boolean(entry)
  })
  return entry
}

async function fileText(path: string) {
  try { return await readFile(path, 'utf8') } catch { return '' }
}

async function waitFile(path: string) {
  await waitUntil(async () => (await fileText(path)).length > 0)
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

function jobIdFor(profile: string, conversation: string, message: string) {
  return createHash('sha256').update(JSON.stringify([profile, conversation, message])).digest('hex')
}

function sessionKeyFor(job: { profile: string; ruleId: string; bot: string; conversation: string; sender: string }) {
  return createHash('sha256')
    .update(JSON.stringify([job.profile, job.ruleId, job.bot, job.conversation, job.sender]))
    .digest('hex')
}

function storedJob(id: string) {
  return {
    id,
    ruleId: 'auto',
    ruleName: '自动规则',
    bot: 'ManualBot',
    profile: 'corp:user',
    conversation: 'cid',
    sender: 'alice',
    message: `msg-${id}`,
    question: '已有问题',
    answer: '已有回答',
    status: 'sent',
    createdAt: '2026-12-19T00:00:00.000Z'
  }
}

test('manual trigger of an auto rule is forced into review with no reply, ack or auto flag, even while stopped', async () => {
  const { directory, binary } = await createManualFixture()
  const host = mockHost({ storage: { config: config(binary, [rule()]) } })
  const worker = await mountWorker(main, { host })
  try {
    await startReady(worker)
    await emit(binary, { message_id: 'manual-auto-1', content: '没有前缀 需要手动处理' })
    const diagnostic = await waitDiagnostic(worker, 'manual-auto-1', entry => entry.triggerable === true)
    assert.equal(diagnostic.suggestedRuleId, 'auto')
    await worker.request('bridge.stop')
    const stopped: any = await worker.request('bridge.state')
    assert.equal(stopped.running, false)
    assert.ok(stopped.diagnostics.some((entry: any) => entry.id === diagnostic.id), '停止监听后诊断仍保留')

    const triggered: any = await worker.request('bridge.triggerDiagnostic', {
      id: diagnostic.id, ruleId: diagnostic.suggestedRuleId
    })
    const job = await waitJob(worker, 'manual-auto-1', 'review')
    assert.equal(job.manualTrigger, true)
    assert.equal(job.ruleId, 'auto')
    assert.equal(job.auto, undefined)
    assert.equal(job.simulated, undefined)
    assert.equal(job.answer, 'manual fixture answer')
    assert.match(job.reviewNote, /手动/)
    assert.match(job.reviewNote, /不会自动发送/)
    assert.equal((await worker.request('bridge.state') as any).diagnostics.some((entry: any) => entry.id === diagnostic.id), false)
    assert.equal(triggered.jobs.some((item: any) => item.message === 'manual-auto-1'), true)
    const stored: any = host.data().storage[`job.${job.id}`]
    assert.equal(stored?.manualTrigger, true)
    assert.equal(stored?.auto, undefined)

    await delay(150)
    assert.equal(await fileText(binary + '.reply'), '', '手动触发的自动规则不得直接回钉钉')
    assert.equal(await fileText(binary + '.ack'), '', '手动触发不得贴收到表情')
    const sends = (await fileText(binary + '.send')).trim().split('\n').filter(Boolean)
    assert.equal(sends.length, 1)
    const send = JSON.parse(sends[0])
    assert.match(send.text, /没有前缀 需要手动处理/)
  } finally {
    await worker.deactivate()
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('manual trigger of an exec rule retains exec behavior and never replies', async () => {
  const { directory, binary } = await createManualFixture()
  const host = mockHost({ storage: { config: config(binary, [
    rule({ id: 'exec', name: '仅执行规则', mode: 'exec' })
  ]) } })
  const worker = await mountWorker(main, { host })
  try {
    await startReady(worker)
    await emit(binary, { message_id: 'manual-exec-1', content: '没有前缀 只执行不回钉钉' })
    const diagnostic = await waitDiagnostic(worker, 'manual-exec-1', entry => entry.triggerable === true)
    await worker.request('bridge.stop')
    await worker.request('bridge.triggerDiagnostic', { id: diagnostic.id, ruleId: 'exec' })
    const job = await waitJob(worker, 'manual-exec-1', 'executed')
    assert.equal(job.manualTrigger, true)
    assert.equal(job.execOnly, true)
    assert.equal(job.auto, undefined)
    assert.equal(job.answer, 'manual fixture answer')
    await delay(120)
    assert.equal(await fileText(binary + '.reply'), '', '仅执行规则不回钉钉')
    assert.equal(await fileText(binary + '.ack'), '', '手动触发不贴收到表情')
    const state: any = await worker.request('bridge.state')
    assert.equal(state.diagnostics.some((entry: any) => entry.id === diagnostic.id), false)
    assert.equal(state.counts.review, 0)
  } finally {
    await worker.deactivate()
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('manual trigger bypasses scope, whitelist and trigger mismatch while preserving media and quote', async () => {
  const { directory, binary } = await createManualFixture()
  const host = mockHost({ storage: { config: config(binary, [
    rule({
      id: 'scoped', name: '越范围规则', mode: 'review',
      targets: ['other-group'], allowedSenders: 'bob', prefix: '#ai '
    })
  ]) } })
  const worker = await mountWorker(main, { host })
  try {
    await startReady(worker)
    const content = '[图片消息](mediaId=@manual-shot) 报价单问题 请查看'
    await emit(binary, {
      message_id: 'manual-media-1',
      conversation_id: 'cid-manual',
      sender_open_dingtalk_id: 'alice',
      sender: 'Alice',
      content,
      attachments: [{ name: '截图.png', mediaId: '@manual-shot' }],
      quotedMessage: { messageId: 'quoted-1', text: '原始引用文本' }
    })
    const diagnostic = await waitDiagnostic(worker, 'manual-media-1', entry => entry.triggerable === true)
    await worker.request('bridge.stop')
    await worker.request('bridge.triggerDiagnostic', { id: diagnostic.id, ruleId: 'scoped' })
    const job = await waitJob(worker, 'manual-media-1', 'review')
    assert.equal(job.manualTrigger, true)
    assert.equal(job.ruleId, 'scoped')
    assert.equal(job.question, content, '未匹配触发词时保留原始正文')
    assert.deepEqual(job.mediaRefs.map((ref: any) => ref.mediaId), ['@manual-shot'])
    assert.equal(job.mediaRefs[0].conversationId, 'cid-manual')
    assert.equal(job.quotedMessageId, 'quoted-1')
    assert.equal(job.quotedText, '原始引用文本')
    await delay(120)
    assert.equal(await fileText(binary + '.reply'), '')
    assert.equal(await fileText(binary + '.ack'), '')
    const sends = (await fileText(binary + '.send')).trim().split('\n').filter(Boolean)
    assert.equal(sends.length, 1)
    const send = JSON.parse(sends[0])
    assert.match(send.text, /manual-shot\.png/)
    assert.match(send.text, /报价单问题 请查看/)
    const state: any = await worker.request('bridge.state')
    assert.equal(state.diagnostics.some((entry: any) => entry.id === diagnostic.id), false)
  } finally {
    await worker.deactivate()
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('manual trigger bypasses resend dedupe and allows explicitly selecting a disabled rule', async () => {
  const { directory, binary } = await createManualFixture()
  const existingJob = storedJob('existing-sent')
  existingJob.createdAt = new Date().toISOString()
  existingJob.question = '没有前缀 重复内容测试'
  const host = mockHost({ storage: {
    config: config(binary, [
      rule({ id: 'auto', name: '自动规则', mode: 'auto' }),
      rule({ id: 'off', name: '停用规则', enabled: false, mode: 'review' })
    ]),
    runtime: { jobs: [existingJob], sessions: {}, seen: ['existing-seen'] }
  } })
  const worker = await mountWorker(main, { host })
  try {
    await startReady(worker)
    await emit(binary, { message_id: 'manual-resent-1', content: '没有前缀 重复内容测试' })
    const diagnostic = await waitDiagnostic(worker, 'manual-resent-1', entry => entry.triggerable === true)
    await worker.request('bridge.stop')
    const before: any = await worker.request('bridge.state')
    assert.equal(before.jobs.length, 1)
    await worker.request('bridge.triggerDiagnostic', { id: diagnostic.id, ruleId: 'off' })
    const job = await waitJob(worker, 'manual-resent-1', 'review')
    assert.equal(job.ruleId, 'off')
    assert.equal(job.ruleName, '停用规则')
    assert.equal(job.manualTrigger, true)
    assert.equal(job.auto, undefined)
    const state: any = await worker.request('bridge.state')
    assert.equal(state.jobs.length, 2)
    assert.equal(state.diagnostics.some((entry: any) => entry.id === diagnostic.id), false)
    await delay(120)
    assert.equal(await fileText(binary + '.reply'), '')
    assert.equal(await fileText(binary + '.ack'), '')
  } finally {
    await worker.deactivate()
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('manual auto-review enforcement survives later config changes, persisted reload and retry', async () => {
  const { directory, binary } = await createManualFixture()
  const host = mockHost({ storage: { config: config(binary, [rule()]) } })
  const worker = await mountWorker(main, { host })
  try {
    await startReady(worker)
    await emit(binary, { message_id: 'manual-enforce-1', content: '没有前缀 强制审核' })
    const diagnostic = await waitDiagnostic(worker, 'manual-enforce-1', entry => entry.triggerable === true)
    await worker.request('bridge.stop')
    await worker.request('bridge.triggerDiagnostic', { id: diagnostic.id, ruleId: 'auto' })
    const reviewed = await waitJob(worker, 'manual-enforce-1', 'review')
    assert.equal(reviewed.manualTrigger, true)
    const current: any = await worker.request('bridge.state')
    const saved = await worker.request('bridge.save', {
      ...current.config,
      rules: [{ ...current.config.rules[0], mode: 'exec' }]
    }) as any
    assert.equal(saved.config.rules[0].mode, 'exec')
    await worker.request('bridge.retryJob', { id: reviewed.id })
    const retried = await waitJob(worker, 'manual-enforce-1', 'review')
    assert.equal(retried.manualTrigger, true)
    assert.equal(retried.execOnly, undefined, '配置改为仅执行后，手动触发的自动任务仍应保持待审核')
    assert.equal(retried.auto, undefined)
    await delay(150)
    assert.equal(await fileText(binary + '.reply'), '')
    assert.equal(await fileText(binary + '.ack'), '')
  } finally {
    await worker.deactivate()
  }

  const persistedId = 'manual-persisted-1'
  const persistedConfig = config(binary, [rule()])
  const persistHost = mockHost({ storage: {
    config: persistedConfig,
    runtime: {
      jobs: [{
        id: persistedId,
        ruleId: 'auto',
        ruleName: '自动规则',
        bot: 'ManualBot',
        profile: 'corp:user',
        conversation: 'cid',
        sender: 'alice',
        message: 'manual-reloaded-1',
        question: '持久化手动任务',
        answer: '',
        status: 'working',
        errorStage: 'timeout',
        manualTrigger: true,
        createdAt: new Date().toISOString()
      }],
      sessions: {},
      seen: []
    }
  } })
  const reloaded = await mountWorker(main, { host: persistHost })
  try {
    const loaded: any = await reloaded.request('bridge.state')
    const loadedJob = loaded.jobs.find((job: any) => job.id === persistedId)
    assert.equal(loadedJob.status, 'unknown')
    assert.equal(loadedJob.manualTrigger, true)
    await reloaded.request('bridge.retryJob', { id: persistedId })
    const finished = await waitJob(reloaded, 'manual-reloaded-1', 'review')
    assert.equal(finished.manualTrigger, true)
    assert.equal(finished.auto, undefined)
    assert.equal(finished.execOnly, undefined)
    await delay(120)
    assert.equal(await fileText(binary + '.reply'), '')
    assert.equal(await fileText(binary + '.ack'), '')
  } finally {
    await reloaded.deactivate()
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('manual trigger keeps duplicate identity, consumed source, unknown-session and capacity checks and retains diagnostics', async () => {
  const { directory, binary } = await createManualFixture()
  const profile = 'corp:user'
  const conversation = 'cid'
  const sender = 'alice'
  const duplicateEvent = { conversation_id: conversation, message_id: 'manual-dup-1' }
  const duplicateId = jobIdFor(profile, conversation, duplicateEvent.message_id)
  const duplicateJob = {
    ...storedJob(duplicateId),
    conversation,
    sender,
    message: duplicateEvent.message_id,
    question: '无前缀 重复身份测试',
    status: 'sent'
  }
  const consumedId = 'consumed-anchor-1'
  const consumedJob = {
    ...storedJob(consumedId),
    conversation,
    sender,
    message: consumedId,
    sourceMessageIds: ['manual-consumed-1', consumedId],
    question: '聚合已有问题',
    status: 'sent'
  }
  const host = mockHost({ storage: {
    config: config(binary, [rule({ mode: 'review', sessionMode: 'single' })]),
    runtime: { jobs: [duplicateJob, consumedJob], sessions: {}, seen: [] }
  } })
  const worker = await mountWorker(main, { host })
  try {
    await startReady(worker)
    await emit(binary, { message_id: 'manual-dup-1', content: '无前缀 重复身份测试' })
    const duplicateDiagnostic = await waitDiagnostic(worker, 'manual-dup-1', entry => entry.triggerable === true)
    await worker.request('bridge.stop')
    let duplicateError = ''
    try {
      await worker.request('bridge.triggerDiagnostic', { id: duplicateDiagnostic.id, ruleId: 'auto' })
    } catch (failure) { duplicateError = String(failure) }
    assert.match(duplicateError, /重复/)
    const afterDuplicate: any = await worker.request('bridge.state')
    assert.equal(afterDuplicate.jobs.length, 2)
    assert.ok(afterDuplicate.diagnostics.some((entry: any) => entry.id === duplicateDiagnostic.id))

    await worker.request('bridge.start')
    await waitUntil(async () => {
      const state: any = await worker.request('bridge.state')
      return state.running && Object.values(state.listeners || {}).some(value => value === 'ready')
    })
    await emit(binary, { message_id: 'manual-consumed-1', content: '无前缀 已合并来源测试' })
    const consumedDiagnostic = await waitDiagnostic(worker, 'manual-consumed-1', entry => entry.triggerable === true)
    await worker.request('bridge.stop')
    let consumedError = ''
    try {
      await worker.request('bridge.triggerDiagnostic', { id: consumedDiagnostic.id, ruleId: 'auto' })
    } catch (failure) { consumedError = String(failure) }
    assert.match(consumedError, /其他任务|重复/)
    const afterConsumed: any = await worker.request('bridge.state')
    assert.equal(afterConsumed.jobs.length, 2)
    assert.ok(afterConsumed.diagnostics.some((entry: any) => entry.id === consumedDiagnostic.id))
  } finally {
    await worker.deactivate()
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }

  // Unknown-session check.
  {
    const { directory: dir2, binary: bin2 } = await createManualFixture()
    const key = sessionKeyFor({ profile, ruleId: 'auto', bot: 'ManualBot', conversation, sender })
    const host2 = mockHost({ storage: {
      config: config(bin2, [rule({ mode: 'review', sessionMode: 'continuous' })]),
      runtime: {
        jobs: [{
          ...storedJob('unknown-session-1'),
          status: 'unknown',
          errorStage: 'timeout',
          conversation,
          sender,
          message: 'unknown-existing'
        }],
        sessions: { [key]: 'chat-unknown' },
        seen: []
      }
    } })
    const worker2 = await mountWorker(main, { host: host2 })
    try {
      await startReady(worker2)
      await emit(bin2, { message_id: 'manual-unknown-1', content: '无前缀 待确认冲突' })
      const diagnostic = await waitDiagnostic(worker2, 'manual-unknown-1', entry => entry.triggerable === true)
      await worker2.request('bridge.stop')
      let unknownError = ''
      try {
        await worker2.request('bridge.triggerDiagnostic', { id: diagnostic.id, ruleId: 'auto' })
      } catch (failure) { unknownError = String(failure) }
      assert.match(unknownError, /待确认/)
      const state: any = await worker2.request('bridge.state')
      assert.equal(state.jobs.length, 1)
      assert.ok(state.diagnostics.some((entry: any) => entry.id === diagnostic.id))
    } finally {
      await worker2.deactivate()
      await rm(dir2, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
  }

  // Capacity check.
  {
    const { directory: dir3, binary: bin3 } = await createManualFixture()
    const fullJobs = Array.from({ length: 20 }, (_, index) => ({
      ...storedJob(`full-${index}`),
      status: 'review',
      question: `待审核问题 ${index}`,
      answer: '',
      createdAt: new Date(Date.now() - index * 1000).toISOString()
    }))
    const host3 = mockHost({ storage: {
      config: config(bin3, [rule({ mode: 'review', sessionMode: 'single' })]),
      runtime: { jobs: fullJobs, sessions: {}, seen: [] }
    } })
    const worker3 = await mountWorker(main, { host: host3 })
    try {
      await startReady(worker3)
      await emit(bin3, { message_id: 'manual-full-1', content: '无前缀 任务已满' })
      const diagnostic = await waitDiagnostic(worker3, 'manual-full-1', entry => entry.triggerable === true)
      await worker3.request('bridge.stop')
      let fullError = ''
      try {
        await worker3.request('bridge.triggerDiagnostic', { id: diagnostic.id, ruleId: 'auto' })
      } catch (failure) { fullError = String(failure) }
      assert.match(fullError, /上限/)
      const state: any = await worker3.request('bridge.state')
      assert.equal(state.jobs.length, 20)
      assert.ok(state.diagnostics.some((entry: any) => entry.id === diagnostic.id))
    } finally {
      await worker3.deactivate()
      await rm(dir3, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
  }
})

test('manual trigger rejects stale profile, missing payload and aggregation races while retaining the diagnostic', async () => {
  const { directory, binary } = await createManualFixture()
  const host = mockHost({ storage: { config: config(binary, [rule({ mode: 'review' })]) } })
  const worker = await mountWorker(main, { host })
  try {
    await startReady(worker)
    await emit(binary, { message_id: 'manual-stale-1', content: '无前缀 切换账号后触发' })
    const staleDiagnostic = await waitDiagnostic(worker, 'manual-stale-1', entry => entry.triggerable === true)

    await emit(binary, { message_id: 'manual-ai-1', content: '无前缀 AI标记', messageAiSendFlag: true })
    const aiDiagnostic = await waitDiagnostic(worker, 'manual-ai-1', entry => entry.triggerable === false)
    let aiError = ''
    try {
      await worker.request('bridge.triggerDiagnostic', { id: aiDiagnostic.id, ruleId: 'auto' })
    } catch (failure) { aiError = String(failure) }
    assert.match(aiError, /原始内容|无法手动触发/)
    assert.ok((await worker.request('bridge.state') as any).diagnostics.some((entry: any) => entry.id === aiDiagnostic.id))

    await emit(binary, { message_id: 'manual-malformed-1', content: '' })
    const malformed = await waitDiagnostic(worker, 'manual-malformed-1', entry => entry.triggerable === false)
    let malformedError = ''
    try {
      await worker.request('bridge.triggerDiagnostic', { id: malformed.id, ruleId: 'auto' })
    } catch (failure) { malformedError = String(failure) }
    assert.match(malformedError, /原始内容|无法手动触发/)
    assert.ok((await worker.request('bridge.state') as any).diagnostics.some((entry: any) => entry.id === malformed.id))

    // Start an active aggregation batch while the unmatched diagnostic is present.
    await emit(binary, { message_id: 'manual-agg-1', content: '无前缀 先发内容' })
    const aggDiagnostic = await waitDiagnostic(worker, 'manual-agg-1', entry => entry.triggerable === true)
    await emit(binary, { message_id: 'manual-agg-2', content: '#ai 后续触发内容' })
    await waitUntil(async () => {
      const state: any = await worker.request('bridge.state')
      return String(state.notice || '').includes('合并')
    })
    let raceError = ''
    try {
      await worker.request('bridge.triggerDiagnostic', { id: aggDiagnostic.id, ruleId: 'auto' })
    } catch (failure) { raceError = String(failure) }
    assert.match(raceError, /合并/)
    const afterRace: any = await worker.request('bridge.state')
    assert.ok(afterRace.diagnostics.some((entry: any) => entry.id === aggDiagnostic.id))
    assert.equal(afterRace.jobs.some((job: any) => job.message === 'manual-agg-1'), false)

    await worker.request('bridge.stop')
    // Stale profile: save a different account while stopped, then try the old diagnostic.
    const current: any = await worker.request('bridge.state')
    await worker.request('bridge.save', { ...current.config, profile: 'other:user' })
    let staleError = ''
    try {
      await worker.request('bridge.triggerDiagnostic', { id: staleDiagnostic.id, ruleId: 'auto' })
    } catch (failure) { staleError = String(failure) }
    assert.match(staleError, /账号/)
    const afterStale: any = await worker.request('bridge.state')
    assert.ok(afterStale.diagnostics.some((entry: any) => entry.id === staleDiagnostic.id))
    assert.equal(afterStale.jobs.some((job: any) => job.message === 'manual-stale-1'), false)
  } finally {
    await worker.deactivate()
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('double-click manual trigger creates exactly one job and keeps successful removal atomic', async () => {
  const { directory, binary } = await createManualFixture()
  const host = mockHost({ storage: { config: config(binary, [rule()]) } })
  const worker = await mountWorker(main, { host })
  try {
    await startReady(worker)
    await emit(binary, { message_id: 'manual-double-1', content: '无前缀 双击测试' })
    const diagnostic = await waitDiagnostic(worker, 'manual-double-1', entry => entry.triggerable === true)
    await worker.request('bridge.stop')
    const results = await Promise.allSettled([
      worker.request('bridge.triggerDiagnostic', { id: diagnostic.id, ruleId: 'auto' }),
      worker.request('bridge.triggerDiagnostic', { id: diagnostic.id, ruleId: 'auto' })
    ])
    assert.equal(results.filter(item => item.status === 'fulfilled').length, 1)
    assert.equal(results.filter(item => item.status === 'rejected').length, 1)
    const rejected = results.find(item => item.status === 'rejected') as PromiseRejectedResult
    assert.match(String(rejected.reason), /正在触发|重复/)
    const job = await waitJob(worker, 'manual-double-1', 'review')
    assert.equal(job.manualTrigger, true)
    const state: any = await worker.request('bridge.state')
    assert.equal(state.jobs.filter((item: any) => item.message === 'manual-double-1').length, 1)
    assert.equal(state.diagnostics.some((entry: any) => entry.id === diagnostic.id), false)
    await delay(120)
    assert.equal(await fileText(binary + '.reply'), '')
    assert.equal(await fileText(binary + '.ack'), '')
  } finally {
    await worker.deactivate()
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('manual trigger failures before persistence retain the diagnostic and do not create a job', async () => {
  const { directory, binary } = await createManualFixture()
  const host = mockHost({ storage: { config: config(binary, [rule()]) } })
  const worker = await mountWorker(main, { host })
  try {
    await startReady(worker)
    await emit(binary, { message_id: 'manual-bad-rule-1', content: '无前缀 选择不存在的规则' })
    const diagnostic = await waitDiagnostic(worker, 'manual-bad-rule-1', entry => entry.triggerable === true)
    await worker.request('bridge.stop')
    let errorText = ''
    try {
      await worker.request('bridge.triggerDiagnostic', { id: diagnostic.id, ruleId: 'missing-rule' })
    } catch (failure) { errorText = String(failure) }
    assert.match(errorText, /不存在|已删除/)
    const state: any = await worker.request('bridge.state')
    assert.equal(state.jobs.length, 0)
    assert.ok(state.diagnostics.some((entry: any) => entry.id === diagnostic.id))
    assert.equal(await fileText(binary + '.send'), '')
    assert.equal(await fileText(binary + '.reply'), '')
  } finally {
    await worker.deactivate()
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('diagnostics stay bounded, evict replay payloads together, and never expose payloads in snapshots', async () => {
  const { directory, binary } = await createManualFixture()
  const host = mockHost({ storage: { config: config(binary, [rule({ mode: 'review' })]) } })
  const worker = await mountWorker(main, { host })
  try {
    await startReady(worker)
    await emit(binary, { message_id: 'evict-first', content: '无前缀 最早一条会被淘汰' })
    const first = await waitDiagnostic(worker, 'evict-first', entry => entry.triggerable === true)
    for (let index = 0; index < 55; index += 1) {
      const content = `${'遮'.repeat(120)} SECRET-TAIL-${index} [图片](mediaId=@secret-media-${index})`
      await emit(binary, {
        message_id: `evict-small-${index}`,
        content,
        quotedMessage: { messageId: `quoted-${index}`, text: `SECRET-QUOTED-${index}` }
      })
    }
    await waitUntil(async () => {
      const state: any = await worker.request('bridge.state')
      return state.diagnostics.some((entry: any) => entry.messageId === 'evict-small-54')
    })
    const bounded: any = await worker.request('bridge.state')
    assert.equal(bounded.diagnostics.length, 50)
    assert.equal(bounded.diagnostics.some((entry: any) => entry.messageId === 'evict-first'), false)
    const boundedJson = JSON.stringify(bounded)
    assert.doesNotMatch(boundedJson, /SECRET-TAIL-/)
    assert.doesNotMatch(boundedJson, /@secret-media-/)
    assert.doesNotMatch(boundedJson, /SECRET-QUOTED-/)

    let staleError = ''
    try {
      await worker.request('bridge.triggerDiagnostic', { id: first.id, ruleId: 'auto' })
    } catch (failure) { staleError = String(failure) }
    assert.match(staleError, /失效|已处理/)

    const latest = bounded.diagnostics.find((entry: any) => entry.messageId === 'evict-small-54')
    const triggerContent = `${'遮'.repeat(120)} SECRET-TAIL-54 [图片](mediaId=@secret-media-54)`
    await worker.request('bridge.triggerDiagnostic', { id: latest.id, ruleId: 'auto' })
    const job = await waitJob(worker, 'evict-small-54', 'review')
    assert.equal(job.question, triggerContent)
    assert.equal(job.mediaRefs[0].mediaId, '@secret-media-54')
    assert.equal(job.quotedMessageId, 'quoted-54')
    assert.equal(job.quotedText, 'SECRET-QUOTED-54')
    assert.equal((await worker.request('bridge.state') as any).diagnostics.length, 49)

    // Byte cap: large triggerable payloads must evict their diagnostic entries as well.
    let firstLargeId = ''
    for (let index = 0; index < 11; index += 1) {
      await emit(binary, {
        message_id: `evict-large-${index}`,
        content: `${'长'.repeat(15970)} SECRET-LARGE-${index}`
      })
      if (index === 0) {
        const entry = await waitDiagnostic(worker, 'evict-large-0', item => item.triggerable === true)
        firstLargeId = entry.id
      }
    }
    await waitUntil(async () => {
      const state: any = await worker.request('bridge.state')
      return state.diagnostics.some((entry: any) => entry.messageId === 'evict-large-10')
    })
    const afterLarge: any = await worker.request('bridge.state')
    assert.ok(afterLarge.diagnostics.length <= 50)
    assert.ok(afterLarge.diagnostics.length < 50, '字节上限应触发整条诊断及载荷同步淘汰')
    assert.doesNotMatch(JSON.stringify(afterLarge), /SECRET-LARGE-/)
    let largeStaleError = ''
    try {
      await worker.request('bridge.triggerDiagnostic', { id: firstLargeId, ruleId: 'auto' })
    } catch (failure) { largeStaleError = String(failure) }
    assert.match(largeStaleError, /失效|已处理/)

    await emit(binary, { message_id: 'manual-too-long', content: '超'.repeat(16001) })
    const tooLong = await waitDiagnostic(worker, 'manual-too-long', entry => entry.triggerable === false)
    let tooLongError = ''
    try {
      await worker.request('bridge.triggerDiagnostic', { id: tooLong.id, ruleId: 'auto' })
    } catch (failure) { tooLongError = String(failure) }
    assert.match(tooLongError, /原始内容未保留|已过期/)
    assert.ok((await worker.request('bridge.state') as any).diagnostics.some((entry: any) => entry.id === tooLong.id))
  } finally {
    await worker.deactivate()
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('self messages are filtered and never become manual-trigger candidates', async () => {
  const { directory, binary } = await createManualFixture()
  await writeFile(binary + '.self', 'self-user')
  const host = mockHost({ storage: { config: config(binary, [rule({ mode: 'review' })]) } })
  const worker = await mountWorker(main, { host })
  try {
    await waitFile(binary + '.getself')
    await delay(150)
    await startReady(worker)
    await emit(binary, {
      message_id: 'manual-self-1',
      sender_open_dingtalk_id: 'self-user',
      sender: '我自己',
      content: '无前缀 自己发的消息'
    })
    await delay(300)
    const state: any = await worker.request('bridge.state')
    assert.equal(state.jobs.length, 0)
    assert.equal(state.diagnostics.some((entry: any) => entry.messageId === 'manual-self-1'), false)
  } finally {
    await worker.deactivate()
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})
