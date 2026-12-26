import { assert, mockHost, mountWorker, test } from 'orca/testing'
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

async function createWorkflowFixture() {
  const directory = await mkdtemp(join(tmpdir(), 'orca-dingtalk-fix-'))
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
const readJson = (suffix, fallback) => { try { return JSON.parse(fs.readFileSync(file(suffix), 'utf8')) } catch { return fallback } }
if (args.includes('+listen-im') || (args.includes('event') && args.includes('consume'))) {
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
    const count = (fs.readFileSync(file('reply'), 'utf8').trim().split('\\n').filter(Boolean)).length
    output({ deliveryStatus: 'DELIVERED', openMessageId: 'reply-' + count })
  })
} else if (args.includes('+messages-add-emoji')) {
  output({ ok: true })
} else if (args.includes('orchestration') && args.includes('send')) {
  readStdin(text => {
    const to = value('--to')
    const isFix = to.includes('Bug 排查修复')
    const chatId = isFix ? 'fix-chat-1' : 'triage-chat-1'
    const reqId = (isFix ? 'fix-req-' : 'triage-req-') + Date.now() + '-' + Math.random().toString(16).slice(2, 6)
    append('send', { to, args, text, chatId, reqId })
    fs.writeFileSync(file(isFix ? 'fix-req' : 'triage-req'), reqId)
    output({ message: { id: reqId, to_handle: 'orca_session_id:' + chatId } })
  })
} else if (args.includes('agent') && args.includes('show')) {
  output({ state: 'idle' })
} else if (args.includes('agent') && args.includes('read')) {
  const target = args.find(arg => arg.startsWith('orca_session_id:')) || ''
  if (target.includes('fix-chat')) {
    const fix = readJson('fix-transcript', { state: 'working', entries: [] })
    output({ orcaSessionId: 'fix-chat-1', state: fix.state, limited: false, entries: fix.entries })
  } else {
    const triage = readJson('triage-transcript', null)
    if (triage) {
      output({ orcaSessionId: 'triage-chat-1', state: triage.state, limited: false, entries: triage.entries })
    } else {
      let reqId = 'triage-req'
      try { reqId = fs.readFileSync(file('triage-req'), 'utf8').trim() || reqId } catch {}
      const ans = readJson('triage-answer', '普通回复')
      output({
        orcaSessionId: 'triage-chat-1', state: 'done', limited: false,
        entries: [
          { kind: 'message', role: 'user', text: 'q [Reply: msg ' + reqId + ']' },
          { kind: 'message', role: 'assistant', text: ans }
        ]
      })
    }
  }
} else if (args.includes('chat') && args.includes('rename')) {
  output({ renamed: true })
} else if (args.includes('get-self')) {
  output([])
} else if (args.includes('+my-groups')) {
  output({ groups: [{ conversationId: 'cid', name: '测试群' }] })
} else if (args.includes('list-all-conversations')) {
  output({ conversations: [] })
} else if (args.includes('user') && args.includes('search')) {
  output({ users: [] })
} else {
  output({})
}
`
  await writeFile(binary, source, 'utf8')
  await chmod(binary, 0o755)
  return { directory, binary }
}

function makeConfig(binary: string, rules: any[]) {
  return { profile: 'corp:user', dwsPath: binary, orcaPath: binary, timeoutSeconds: 30, rules }
}

function makeRule(overrides: Record<string, unknown> = {}) {
  return {
    id: 'r1', name: '测试反馈 · Bug 排查', enabled: true, kind: 'group', targets: ['cid'],
    bot: '测试问题排查', prefix: 'bug, 报错', excludeWords: '', allowedSenders: 'alice',
    mode: 'review', sessionMode: 'topic', matchMode: 'contains',
    replyPrompt: '输出 [[REPLY]]...[[/REPLY]] 和 【内部排查】',
    ...overrides
  }
}

async function emit(binary: string, patch: Record<string, unknown> = {}) {
  await writeFile(binary + '.inbox', JSON.stringify({
    type: 'user_im_message_receive_group',
    message_id: 'm-' + Math.random().toString(16).slice(2, 8),
    conversation_id: 'cid',
    sender_open_dingtalk_id: 'alice',
    sender: 'Double Fu 付双双',
    content: 'bug 保存报错 DHRVI-2118',
    ...patch
  }) + '\n', { flag: 'a' })
}

async function fileText(path: string) {
  try { return await readFile(path, 'utf8') } catch { return '' }
}

async function startReady(worker: any) {
  await worker.request('bridge.start')
  await waitUntil(async () => {
    const state: any = await worker.request('bridge.state')
    return state.running && Object.values(state.listeners).every(status => status === 'ready')
  })
}

test('dual-section [[REPLY]] extracts external reply, isolates internalNotes, and blocks malformed auto sends', async () => {
  const { directory, binary } = await createWorkflowFixture()
  await writeFile(binary + '.triage-answer', JSON.stringify([
    '[[REPLY]]',
    '已定位到问题（弹窗保存未过滤空白行），这边安排处理，修好发布测试环境后通知你。',
    '[[/REPLY]]',
    '',
    '【内部排查】',
    '- 关联任务：DHRVI-2118',
    '- 修改位置：src/views/CertType.vue:120'
  ].join('\n')))
  const host = mockHost({ storage: { config: makeConfig(binary, [makeRule({ mode: 'auto' })]) } })
  const worker = await mountWorker(main, { host })
  try {
    await startReady(worker)
    await emit(binary, { message_id: 'env-ok' })
    let okJob: any = null
    await waitUntil(async () => {
      const state: any = await worker.request('bridge.state')
      okJob = state.jobs.find((item: any) => item.message === 'env-ok')
      return okJob?.status === 'sent'
    })
    assert.equal(okJob.answer, '已定位到问题（弹窗保存未过滤空白行），这边安排处理，修好发布测试环境后通知你。')
    assert.match(okJob.internalNotes, /CertType\.vue:120/)
    const replies = await fileText(binary + '.reply')
    assert.match(replies, /已定位到问题（弹窗保存未过滤空白行）/)
    assert.doesNotMatch(replies, /【内部排查】/)
    assert.doesNotMatch(replies, /CertType\.vue/)
    assert.doesNotMatch(replies, /\[\[REPLY\]\]/)

    // Unstructured reply under auto rule with [[REPLY]] prompt must fall back to review instead of leaking internal details.
    await writeFile(binary + '.triage-answer', JSON.stringify('【内部排查】直接泄露了 SQL SELECT * FROM t'))
    await emit(binary, { message_id: 'env-plain', content: 'bug 另一个保存报错 DHRVI-2119' })
    let plainJob: any = null
    await waitUntil(async () => {
      const state: any = await worker.request('bridge.state')
      plainJob = state.jobs.find((item: any) => item.message === 'env-plain')
      return plainJob?.status === 'review'
    })
    assert.match(plainJob.reviewNote, /\[\[REPLY\]\]/)
    assert.equal((await fileText(binary + '.reply')).includes('SELECT * FROM t'), false)
  } finally {
    await worker.deactivate()
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('syncResult works on review jobs with out-of-window fallback, and approve works on unknown jobs', async () => {
  const { directory, binary } = await createWorkflowFixture()
  await writeFile(binary + '.triage-transcript', JSON.stringify({
    state: 'done',
    entries: [
      { kind: 'message', role: 'user', text: 'owner 在 Orca 里又追问了一轮' },
      { kind: 'message', role: 'assistant', text: '[[REPLY]]\n已核实是配置问题，按引导开启即可。\n[[/REPLY]]\n\n【内部排查】\n已核对配置表' }
    ]
  }))
  const host = mockHost({
    storage: {
      config: makeConfig(binary, [makeRule({ mode: 'review' })]),
      'state.v2': { v: 2, jobIds: ['rev-sync', 'unk-manual'], seenChunks: 0, seenCount: 0, sessions: {} },
      'job.rev-sync': {
        id: 'rev-sync', ruleId: 'r1', ruleName: '测试反馈 · Bug 排查', bot: '测试问题排查',
        profile: 'corp:user', conversation: 'cid', sender: 'alice', message: 'm-rev',
        question: 'bug', answer: '旧草稿', status: 'review', createdAt: '2026-12-25T01:00:00.000Z',
        sessionChat: 'triage-chat-1', requestId: 'dropped-old-req'
      },
      'job.unk-manual': {
        id: 'unk-manual', ruleId: 'r1', ruleName: '测试反馈 · Bug 排查', bot: '测试问题排查',
        profile: 'corp:user', conversation: 'cid', sender: 'alice', message: 'm-unk',
        question: 'bug2', answer: '', status: 'unknown', errorStage: 'timeout',
        createdAt: '2026-12-25T01:01:00.000Z', sessionChat: 'triage-chat-2', requestId: 'req-unk'
      }
    }
  })
  const worker = await mountWorker(main, { host })
  try {
    const synced: any = await worker.request('bridge.syncResult', { id: 'rev-sync' })
    const revJob = synced.jobs.find((item: any) => item.id === 'rev-sync')
    assert.equal(revJob.status, 'review')
    assert.equal(revJob.answer, '已核实是配置问题，按引导开启即可。')
    assert.match(revJob.internalNotes, /已核对配置表/)
    assert.equal(revJob.manualInterjection, true)

    const approvedUnknown: any = await worker.request('bridge.approve', { id: 'unk-manual', answer: '手写发出的回复' })
    const unkJob = approvedUnknown.jobs.find((item: any) => item.id === 'unk-manual')
    assert.equal(unkJob.status, 'sent')
    assert.match(await fileText(binary + '.reply'), /手写发出的回复/)
  } finally {
    await worker.deactivate()
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('fix handoff enforces serial lock, syncs [[FIX_REPLY]], and delivers fix reply to original monitor without overwriting initial answer', async () => {
  const { directory, binary } = await createWorkflowFixture()
  await writeFile(binary + '.fix-transcript', JSON.stringify({
    state: 'working',
    entries: [{ kind: 'message', role: 'user', text: 'handoff' }]
  }))
  const host = mockHost({
    storage: {
      config: makeConfig(binary, [makeRule({ mode: 'review' })]),
      'state.v2': { v: 2, jobIds: ['job-a', 'job-b'], seenChunks: 0, seenCount: 0, sessions: {} },
      'job.job-a': {
        id: 'job-a', ruleId: 'r1', ruleName: '测试反馈 · Bug 排查', bot: '测试问题排查',
        profile: 'corp:user', conversation: 'cid', sender: 'alice', senderName: 'Double Fu 付双双',
        message: 'm-a', question: 'bug 保存报错 DHRVI-2118',
        answer: '已定位到问题，这边安排处理。', internalNotes: '根因：前端未过滤空行',
        issueKeys: ['DHRVI-2118'], status: 'sent', createdAt: '2026-12-25T01:00:00.000Z'
      },
      'job.job-b': {
        id: 'job-b', ruleId: 'r1', ruleName: '测试反馈 · Bug 排查', bot: '测试问题排查',
        profile: 'corp:user', conversation: 'cid', sender: 'alice', senderName: 'Double Fu 付双双',
        message: 'm-b', question: '另一个问题', answer: '排查中',
        status: 'sent', createdAt: '2026-12-25T01:05:00.000Z'
      }
    }
  })
  const worker = await mountWorker(main, { host })
  try {
    const started: any = await worker.request('bridge.handoffFix', { id: 'job-a', note: '优先修' })
    const jobA1 = started.jobs.find((item: any) => item.id === 'job-a')
    assert.equal(jobA1.fixStatus, 'working')
    assert.equal(jobA1.fixSessionChat, 'fix-chat-1')

    const sends = await fileText(binary + '.send')
    assert.match(sends, /明确授权转交/)
    assert.match(sends, /根因：前端未过滤空行/)
    assert.match(sends, /优先修/)
    assert.match(sends, /DHRVI-2118 bug 保存报错/)

    await assert.rejects(
      worker.request('bridge.handoffFix', { id: 'job-b' }),
      /已有修复任务正在处理中/
    )

    // Complete fix in transcript and sync.
    await writeFile(binary + '.fix-transcript', JSON.stringify({
      state: 'done',
      entries: [
        { kind: 'message', role: 'user', text: 'handoff [Reply: msg ' + jobA1.fixRequestId + ']' },
        {
          kind: 'message', role: 'assistant',
          text: '[[FIX_REPLY]]\nDHRVI-2118 已修复并部署测试环境，麻烦复测下，有问题随时反馈。\n[[/FIX_REPLY]]\n\n修改文件：CertType.vue'
        }
      ]
    }))
    const synced: any = await worker.request('bridge.syncFix', { id: 'job-a' })
    const jobA2 = synced.jobs.find((item: any) => item.id === 'job-a')
    assert.equal(jobA2.fixStatus, 'ready')
    assert.equal(jobA2.fixAnswer, 'DHRVI-2118 已修复并部署测试环境，麻烦复测下，有问题随时反馈。')
    assert.equal(jobA2.fixInternal, '修改文件：CertType.vue')

    // Reject sending raw marker in fix reply.
    await assert.rejects(
      worker.request('bridge.sendFixReply', { id: 'job-a', answer: '[[FIX_REPLY]] 未清理' }),
      /内部标记/
    )

    const sentFix: any = await worker.request('bridge.sendFixReply', { id: 'job-a', answer: jobA2.fixAnswer })
    const jobA3 = sentFix.jobs.find((item: any) => item.id === 'job-a')
    assert.equal(jobA3.fixStatus, 'sent')
    assert.equal(jobA3.answer, '已定位到问题，这边安排处理。', '首次回复内容不能被复测通知覆盖')
    const replyLog = await fileText(binary + '.reply')
    assert.match(replyLog, /DHRVI-2118 已修复并部署测试环境/)
    const parsedReply = JSON.parse(replyLog.trim().split('\n').pop() || '{}')
    const keyIdx = parsedReply.args.indexOf('--idempotency-key')
    assert.ok(keyIdx >= 0 && parsedReply.args[keyIdx + 1] !== 'job-a', '复测通知不能复用首次回复的 idempotency-key')

    // Job B can dismiss fix cleanly.
    const dismissed: any = await worker.request('bridge.dismissFix', { id: 'job-b' })
    assert.equal(dismissed.jobs.find((item: any) => item.id === 'job-b').fixStatus, 'dismissed')
  } finally {
    await worker.deactivate()
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('sent jobs sync latest bot discussion without altering status, handoffFix refreshes latest notes and blocks while working, and sendCorrectionReply uses distinct idempotency key', async () => {
  const { directory, binary } = await createWorkflowFixture()
  await writeFile(binary + '.triage-transcript', JSON.stringify({
    state: 'working',
    entries: [
      { kind: 'message', role: 'user', text: 'q [Reply: msg req-sent]' },
      { kind: 'message', role: 'assistant', text: '初版排查结论' },
      { kind: 'message', role: 'user', text: 'owner：不对，再核对下 DHRVI-2099' }
    ]
  }))
  const host = mockHost({
    storage: {
      config: makeConfig(binary, [makeRule({ mode: 'auto' })]),
      'state.v2': { v: 2, jobIds: ['sent-1'], seenChunks: 0, seenCount: 0, sessions: {} },
      'job.sent-1': {
        id: 'sent-1', ruleId: 'r1', ruleName: '测试反馈 · Bug 排查', bot: '测试问题排查',
        profile: 'corp:user', conversation: 'cid', sender: 'alice', senderName: 'Celin Zhang',
        message: 'm-sent-1', question: '[图片消息](mediaId=@img1)',
        answer: '初版对外回复', internalNotes: '初版内部排查：误判为数据问题',
        auto: true, status: 'sent', createdAt: '2026-12-25T02:00:00.000Z',
        sessionChat: 'triage-chat-1', requestId: 'req-sent'
      }
    }
  })
  const worker = await mountWorker(main, { host })
  try {
    // 1. handoffFix must block while triage session is still working.
    await assert.rejects(
      worker.request('bridge.handoffFix', { id: 'sent-1' }),
      /仍在回复中/
    )

    // 2. Plain-text discussion finish: syncResult updates syncedNotes without overwriting original internalNotes, answer, or status.
    await writeFile(binary + '.triage-transcript', JSON.stringify({
      state: 'done',
      entries: [
        { kind: 'message', role: 'user', text: 'q [Reply: msg req-sent]' },
        { kind: 'message', role: 'assistant', text: '初版排查结论' },
        { kind: 'message', role: 'user', text: 'owner：不对，再核对下 DHRVI-2099' },
        { kind: 'message', role: 'assistant', text: '已核对：实际关联 DHRVI-2099，原因是前端未配置自适应列宽。' }
      ]
    }))
    const syncedPlain: any = await worker.request('bridge.syncResult', { id: 'sent-1' })
    const job1 = syncedPlain.jobs.find((item: any) => item.id === 'sent-1')
    assert.equal(job1.status, 'sent')
    assert.equal(job1.answer, '初版对外回复')
    assert.equal(job1.internalNotes, '初版内部排查：误判为数据问题')
    assert.match(job1.syncedNotes, /DHRVI-2099/)
    assert.equal(job1.correctionAnswer, undefined)

    // 3. Structured [[REPLY]] discussion finish: populates correctionAnswer draft as well.
    await writeFile(binary + '.triage-transcript', JSON.stringify({
      state: 'done',
      entries: [
        { kind: 'message', role: 'user', text: 'q [Reply: msg req-sent]' },
        { kind: 'message', role: 'user', text: 'owner：请给个更正回复' },
        { kind: 'message', role: 'assistant', text: '[[REPLY]]\n更正下：已确认是前端列宽配置问题，这边安排处理。\n[[/REPLY]]\n\n【内部排查】\n- 关联任务：DHRVI-2099\n- 疑似根因：前端列宽固定百分比' }
      ]
    }))
    const syncedStructured: any = await worker.request('bridge.syncResult', { id: 'sent-1' })
    const job2 = syncedStructured.jobs.find((item: any) => item.id === 'sent-1')
    assert.equal(job2.status, 'sent')
    assert.equal(job2.correctionStatus, 'draft')
    assert.equal(job2.correctionAnswer, '更正下：已确认是前端列宽配置问题，这边安排处理。')
    assert.match(job2.syncedNotes, /前端列宽固定百分比/)

    // 4. sendCorrectionReply delivers with a distinct idempotency key and preserves initial answer.
    const corrected: any = await worker.request('bridge.sendCorrectionReply', { id: 'sent-1', answer: job2.correctionAnswer })
    const job3 = corrected.jobs.find((item: any) => item.id === 'sent-1')
    assert.equal(job3.status, 'sent')
    assert.equal(job3.answer, '初版对外回复')
    assert.equal(job3.correctionStatus, 'sent')
    assert.equal(job3.correctionSeq, 1)
    const replyLog = await fileText(binary + '.reply')
    const parsedReply = JSON.parse(replyLog.trim().split('\n').pop() || '{}')
    const keyIdx = parsedReply.args.indexOf('--idempotency-key')
    assert.ok(keyIdx >= 0 && parsedReply.args[keyIdx + 1] !== 'sent-1', '更正回复必须使用独立幂等键')

    // 5. Even without prior manual sync, handoffFix refreshes triage transcript and uses latest notes + DHRVI-2101 in handoff & title.
    await writeFile(binary + '.triage-transcript', JSON.stringify({
      state: 'done',
      entries: [
        { kind: 'message', role: 'user', text: 'q [Reply: msg req-sent]' },
        { kind: 'message', role: 'user', text: 'owner：最终定为 DHRVI-2101' },
        { kind: 'message', role: 'assistant', text: '- 关联任务：DHRVI-2101\n- 疑似根因：证书列表缺少自适应宽度' }
      ]
    }))
    const handed: any = await worker.request('bridge.handoffFix', { id: 'sent-1' })
    assert.equal(handed.jobs.find((item: any) => item.id === 'sent-1').fixStatus, 'working')
    const sends = await fileText(binary + '.send')
    assert.match(sends, /owner 在 Orca 讨论后的最新排查结论/)
    assert.match(sends, /DHRVI-2101 证书列表缺少自适应宽度/)
  } finally {
    await worker.deactivate()
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('custom aiReplyPrefix is used when delivering replies and empty prefix sends plain body', async () => {
  const { directory, binary } = await createWorkflowFixture()
  const host = mockHost({
    storage: {
      config: { ...makeConfig(binary, [makeRule({ mode: 'review' })]), aiReplyPrefix: '【测试助手】' },
      'state.v2': { v: 2, jobIds: ['rev-prefix', 'rev-empty'], seenChunks: 0, seenCount: 0, sessions: {} },
      'job.rev-prefix': {
        id: 'rev-prefix', ruleId: 'r1', ruleName: '测试反馈 · Bug 排查', bot: '测试问题排查',
        profile: 'corp:user', conversation: 'cid', sender: 'alice', message: 'm-p1',
        question: 'bug 1', answer: '自定义前缀正文', status: 'review', createdAt: '2026-12-25T03:00:00.000Z'
      },
      'job.rev-empty': {
        id: 'rev-empty', ruleId: 'r1', ruleName: '测试反馈 · Bug 排查', bot: '测试问题排查',
        profile: 'corp:user', conversation: 'cid', sender: 'alice', message: 'm-p2',
        question: 'bug 2', answer: '无前缀正文', status: 'review', createdAt: '2026-12-25T03:01:00.000Z'
      }
    }
  })
  const worker = await mountWorker(main, { host })
  try {
    await worker.request('bridge.approve', { id: 'rev-prefix', answer: '自定义前缀正文' })
    const customLog = JSON.parse((await fileText(binary + '.reply')).trim().split('\n').pop() || '{}')
    assert.equal(customLog.text, '【测试助手】\n自定义前缀正文')

    const nextCfg = { ...(await worker.request('bridge.state') as any).config, aiReplyPrefix: '' }
    await worker.request('bridge.save', nextCfg)
    await worker.request('bridge.approve', { id: 'rev-empty', answer: '无前缀正文' })
    const emptyLog = JSON.parse((await fileText(binary + '.reply')).trim().split('\n').pop() || '{}')
    assert.equal(emptyLog.text, '无前缀正文')
  } finally {
    await worker.deactivate()
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})
