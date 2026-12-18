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

async function createV011Fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'orca-dingtalk-v011-'))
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
    if (!fs.existsSync(file('inbox'))) return
    const lines = fs.readFileSync(file('inbox'), 'utf8').split('\\n').filter(Boolean)
    for (; processed < lines.length; processed += 1) console.log(lines[processed])
  }, 20)
  const stop = () => { clearInterval(timer); process.exit(0) }
  process.on('SIGTERM', stop)
} else if (args.includes('+messages-resource-download')) {
  fs.writeFileSync('shot.png', 'PNGDATA')
  output({ path: 'shot.png' })
} else if (args.includes('+messages-add-emoji')) {
  fs.appendFileSync(file('emoji'), JSON.stringify({ args }) + '\\n')
  output({ success: true })
} else if (args.includes('orchestration') && args.includes('send')) {
  readStdin(text => {
    const chat = 'chat-' + Date.now() + '-' + Math.random().toString(16).slice(2, 8)
    const requestId = 'req-' + chat
    const subject = value('--subject')
    fs.writeFileSync(file('chat.' + chat), JSON.stringify({ requestId, subject }))
    fs.appendFileSync(file('send'), JSON.stringify({ args, text, chat }) + '\\n')
    output({ message: { id: requestId, to_handle: 'orca_session_id:' + chat } })
  })
} else if (args.includes('chat') && args.includes('rename')) {
  fs.appendFileSync(file('rename'), JSON.stringify({ session: value('--session'), name: value('--name') }) + '\\n')
  output({ applied: true, name: value('--name') })
} else if (args.includes('+messages-reply')) {
  readStdin(text => {
    fs.appendFileSync(file('reply'), JSON.stringify({ args, text }) + '\\n')
    output({ deliveryStatus: 'DELIVERED', openMessageId: 'reply' })
  })
} else if (args.includes('agent') && args.includes('show')) {
  process.exit(1)
} else if (args.includes('agent') && args.includes('read')) {
  const limit = Number(value('--limit') || '20')
  if (limit === 1) {
    output({ orcaSessionId: 'chat-old', state: 'working', limited: false, entries: [] })
  } else {
    const idArg = args.find(item => item.startsWith('orca_session_id:')) || ''
    const chat = idArg.replace('orca_session_id:', '')
    let info = null
    try { info = JSON.parse(fs.readFileSync(file('chat.' + chat), 'utf8')) } catch {}
    if (info?.subject?.includes('截断记录')) {
      output({ orcaSessionId: chat, state: 'done', limited: true, entries: [
        { kind: 'message', role: 'assistant', text: 'rotated answer' }
      ] })
    } else if (info?.subject?.includes('人工插话')) {
      output({ orcaSessionId: chat, state: 'done', limited: false, entries: [
        { kind: 'message', role: 'user', text: 'prompt [Reply: ' + info.requestId + ']' },
        { kind: 'message', role: 'user', text: '人工插话' },
        { kind: 'message', role: 'assistant', text: 'manual answer' }
      ] })
    } else {
      output({ orcaSessionId: chat, state: 'done', limited: false, entries: [
        { kind: 'message', role: 'user', text: 'prompt [Reply: ' + (info?.requestId || '') + ']' },
        { kind: 'message', role: 'assistant', text: 'answer for ' + (info?.subject || chat) }
      ] })
    }
  }
} else if (args.includes('get-self')) {
  output([])
} else if (args.includes('+my-groups')) {
  output({ groups: [] })
} else if (args.includes('list-all-conversations')) {
  output({ conversationList: [] })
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
    id: 'agg', name: '聚合规则', enabled: true, kind: 'all-direct', targets: [],
    bot: 'BotAgg', prefix: '看下, bug', allowedSenders: 'alice', mode: 'review',
    sessionMode: 'single', matchMode: 'contains', replyPrompt: '', ...overrides
  }
}

function config(binary: string, rules: any[]) {
  return { profile: 'corp:user', dwsPath: binary, orcaPath: binary, timeoutSeconds: 30, rules }
}

async function emit(binary: string, event: Record<string, unknown>) {
  await writeFile(binary + '.inbox',
    JSON.stringify({ type: 'user_im_message_receive_o2o_all', conversation_id: 'conv-agg',
      sender_open_dingtalk_id: 'alice', sender: 'Alice', ...event }) + '\n',
    { flag: 'a' })
}

test('v0.1.1: aggregates lookback messages, downloads screenshots, isolates busy sessions, reviews manual interjections and handles limited transcripts', async () => {
  const { directory, binary } = await createV011Fixture()
  const busyKey = createHash('sha256')
    .update(JSON.stringify(['corp:user', 'busy', 'BotBusy', 'conv-busy', 'bob'])).digest('hex')
  const host = mockHost({ storage: { config: config(binary, [
    rule(),
    rule({ id: 'busy', name: '忙碌会话', bot: 'BotBusy', allowedSenders: 'bob', prefix: '看下', sessionMode: 'continuous', mode: 'review' }),
    rule({ id: 'manual', name: '人工插话', bot: 'BotManual', allowedSenders: 'carol', prefix: '看下', mode: 'auto' }),
    rule({ id: 'rot', name: '截断记录', bot: 'BotRot', allowedSenders: 'dave', prefix: '看下', mode: 'review' })
  ]), runtime: { jobs: [], sessions: { [busyKey]: 'chat-old' }, seen: [] } } })
  const worker = await mountWorker(main, { host })
  try {
    await worker.request('bridge.start')
    await waitUntil(async () => {
      const state: any = await worker.request('bridge.state')
      return state.running && state.listeners.agg === 'ready'
    })
    await emit(binary, { conversation_id: 'conv-agg', sender_open_dingtalk_id: 'alice', message_id: 'img-1', content: '[图片消息](mediaId=@img1)' })
    await delay(60)
    await emit(binary, { conversation_id: 'conv-agg', sender_open_dingtalk_id: 'alice', message_id: 'text-1', content: '帮看下 薪资包下载报错' })
    await emit(binary, { conversation_id: 'conv-busy', sender_open_dingtalk_id: 'bob', message_id: 'busy-1', content: '看下 会话串台' })
    await emit(binary, { conversation_id: 'conv-manual', sender_open_dingtalk_id: 'carol', message_id: 'manual-1', content: '看下 自动规则' })
    await emit(binary, { conversation_id: 'conv-rot', sender_open_dingtalk_id: 'dave', message_id: 'rot-1', content: '看下 截断记录' })

    let state: any
    await waitUntil(async () => {
      state = await worker.request('bridge.state')
      return state.jobs.length === 4 && state.jobs.every((job: any) => job.status === 'review')
    })

    const aggJob = state.jobs.find((job: any) => job.message === 'text-1')
    assert.ok(aggJob)
    assert.match(aggJob.question, /连续发送了 2 条消息/)
    assert.match(aggJob.question, /\[图片\]/)
    assert.match(aggJob.question, /帮看下 薪资包下载报错/)
    assert.deepEqual(aggJob.sourceMessageIds, ['img-1', 'text-1'])
    assert.equal(aggJob.answer, 'answer for 聚合规则｜Alice：帮看下 薪资包下载报错')

    const sends = (await readFile(binary + '.send', 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    const aggSend = sends.find((item: any) => item.text.includes('帮看下 薪资包下载报错'))
    assert.ok(aggSend)
    assert.match(aggSend.text, /shot\.png/)
    assert.match(aggSend.text, /附加的截图已自动下载/)
    assert.ok(aggSend.text.includes('合并说明'))
    const renames = (await readFile(binary + '.rename', 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    assert.ok(renames.some((item: any) => item.name === '聚合规则｜Alice：帮看下 薪资包下载报错' && item.session.startsWith('chat-')))

    const busyJob = state.jobs.find((job: any) => job.message === 'busy-1')
    assert.ok(busyJob)
    const busySend = sends.find((item: any) => item.text.includes('看下 会话串台'))
    assert.equal(busySend.args[busySend.args.indexOf('--chat') + 1], 'new', '旧会话仍在运行时应自动开启新会话隔离')
    assert.equal(busyJob.status, 'review')

    const manualJob = state.jobs.find((job: any) => job.message === 'manual-1')
    assert.ok(manualJob)
    assert.equal(manualJob.manualInterjection, true)
    assert.match(manualJob.reviewNote, /人工插话/)
    let replyExists = true
    try { await readFile(binary + '.reply') } catch { replyExists = false }
    assert.equal(replyExists, false, '人工插话时自动规则不得发送')

    const rotJob = state.jobs.find((job: any) => job.message === 'rot-1')
    assert.ok(rotJob)
    assert.equal(rotJob.answer, 'rotated answer', 'limit 截断时按发送前快照兜底读取最后回答')

    assert.equal(
      (state.diagnostics || []).some((entry: any) => entry.messageId === 'img-1' || entry.preview?.includes('@img1')),
      false,
      '被前向回溯吸收的消息不应残留在诊断日志中'
    )

    await waitUntil(async () => {
      try {
        const raw = await readFile(binary + '.emoji', 'utf8')
        return raw.trim().length > 0
      } catch {
        return false
      }
    }, 200, 25)
    const emojis = (await readFile(binary + '.emoji', 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    assert.equal(emojis.length, 1, '只有自动回复规则应贴收到表情，审核规则不贴')
    assert.equal(emojis[0].args[emojis[0].args.indexOf('--emoji') + 1], '收到')
    assert.equal(emojis[0].args[emojis[0].args.indexOf('--msg-id') + 1], 'manual-1')
    assert.ok(emojis[0].args.includes('--yes'))

    await emit(binary, {
      conversation_id: 'conv-agg',
      sender_open_dingtalk_id: 'alice',
      message_id: 'dup-resend-1',
      content: '[图片消息](mediaId=@img1)bug 帮看下 薪资包下载报错'
    })
    await waitUntil(async () => {
      const current: any = await worker.request('bridge.state')
      return (current.diagnostics || []).some((entry: any) => entry.reason.includes('重复'))
    })
    const afterResend: any = await worker.request('bridge.state')
    assert.equal(afterResend.jobs.length, 4, '短时间内重发相同截图和正文应去重，不再新建任务')

    await worker.request('bridge.stop')
    const sendsBefore = sends.length
    await writeFile(binary + '.chat.chat-sync', JSON.stringify({
      requestId: 'req-sync', subject: '钉钉 同步规则'
    }))
    const syncHost = mockHost({ storage: { config: config(binary, []), runtime: { jobs: [{
      id: 'unk-sync', ruleId: 'missing', ruleName: '同步规则', bot: 'BotSync', profile: 'corp:user',
      conversation: 'conv-sync', sender: 'alice', message: 'm-sync', question: '问题', answer: '',
      status: 'unknown', errorStage: 'timeout', createdAt: new Date().toISOString(),
      sessionChat: 'chat-sync', requestId: 'req-sync'
    }], sessions: {}, seen: [] } } })
    const syncWorker = await mountWorker(main, { host: syncHost })
    try {
      const synced: any = await syncWorker.request('bridge.syncResult', { id: 'unk-sync' })
      assert.equal(synced.jobs[0].status, 'review')
      assert.equal(synced.jobs[0].answer, 'answer for 钉钉 同步规则')
  
      const retryHost = mockHost({ storage: { config: config(binary, []), runtime: { jobs: [{
        id: 'unk-retry', ruleId: 'missing', ruleName: '同步规则', bot: 'BotSync', profile: 'corp:user',
        conversation: 'conv-sync', sender: 'alice', message: 'm-retry', question: '问题', answer: '',
        status: 'unknown', errorStage: 'timeout', createdAt: new Date().toISOString(),
        sessionChat: 'chat-sync', requestId: 'req-sync'
      }], sessions: {}, seen: [] } } })
      const retryWorker = await mountWorker(main, { host: retryHost })
      try {
        const retried: any = await retryWorker.request('bridge.retryJob', { id: 'unk-retry' })
        assert.equal(retried.jobs[0].status, 'review')
        assert.equal(retried.jobs[0].answer, 'answer for 钉钉 同步规则')
            assert.match(retried.notice, /未重新调用 Bot/)
      } finally {
        await retryWorker.deactivate()
      }
    } finally {
      await syncWorker.deactivate()
    }
    assert.equal(sends.length, sendsBefore, '同步结果和重试前读历史都不应重新调用 Bot')
  } finally {
    await worker.deactivate()
    await rm(directory, { recursive: true, force: true })
  }
})
