import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { mkdtemp, writeFile, chmod, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import * as main from './worker'

async function waitUntil(check: () => Promise<boolean>, attempts = 1500, pause = 20) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (await check()) return
    await delay(pause)
  }
  throw new Error('等待条件超时')
}

test('fake CLI flow: explicit scopes, discovery, review/auto replies, session reset and hot save', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'orca-dingtalk-test-'))
  const binary = join(directory, 'fixture')
  const source = `#!${process.execPath}
const fs = require('node:fs')
const args = process.argv.slice(2)
const output = result => console.log(JSON.stringify({ok:true,result}))
const value = flag => { const index = args.indexOf(flag); return index >= 0 ? args[index + 1] : '' }
const readStdin = callback => {
  let text = ''
  process.stdin.on('data', chunk => text += chunk)
  process.stdin.on('end', () => callback(text))
}
if (args.includes('+listen-im')) {
  fs.appendFileSync(__filename + '.listeners', JSON.stringify(args) + '\\n')
  console.error('[event] ready event_key=fixture')
  const kind = value('--kind')
  const chat = value('--chat-id')
  const sender = value('--open-dingtalk-id')
  if (kind === 'group' && chat) {
    const content = chat === 'cid2' ? '#AI：hello' : '#ai hello'
    console.log(JSON.stringify({
      type:'user_im_message_receive_group', message_id:'msg-' + chat, conversation_id:chat,
      sender_open_dingtalk_id:'alice', sender:'Alice', content
    }))
    if (chat === 'cid') {
      console.log(JSON.stringify({
        type:'user_im_message_receive_group', message_id:'msg-bob-prefix', conversation_id:'cid',
        sender_open_dingtalk_id:'bob', sender:'Bob', content:'#aihello'
      }))
      console.log(JSON.stringify({
        type:'user_im_message_receive_group', message_id:'msg-alice-prefix', conversation_id:'cid',
        sender_open_dingtalk_id:'alice', sender:'Alice', content:'#aihello'
      }))
    }
  } else if (kind === 'all-group') {
    console.log(JSON.stringify({
      type:'user_im_message_receive_group_all', message_id:'msg-all', conversation_id:'cid-other',
      sender_open_dingtalk_id:'bob', sender:'Bob', content:'#ai wildcard'
    }))
  } else if (kind === 'sender' && sender) {
    console.log(JSON.stringify({
      type:'user_im_message_receive_user', message_id:'msg-sender', conversation_id:'direct-' + sender,
      sender_open_dingtalk_id:sender, sender:'Alice', content:'#ai direct'
    }))
  }
  const timer = setInterval(() => {}, 1000)
  process.on('SIGTERM', () => { clearInterval(timer); process.exit(0) })
} else if (args.includes('+messages-reply')) {
  readStdin(text => {
    fs.writeFileSync(__filename + '.reply', JSON.stringify({ args, text }))
    output({ deliveryStatus:'DELIVERED', openMessageId:'reply' })
  })
} else if (args.includes('orchestration') && args.includes('send')) {
  readStdin(text => {
    fs.appendFileSync(__filename + '.send', JSON.stringify({ args, text }) + '\\n')
    output({ message:{ id:'request', to_handle:'orca_session_id:chat' } })
  })
} else if (args.includes('agent') && args.includes('read')) {
  output({ orcaSessionId:'chat', state:'done', limited:false, entries:[
    { kind:'message', role:'user', text:'question [Reply: msg request]' },
    { kind:'tool', name:'shell', state:'failed' },
    { kind:'message', role:'assistant', text:'fixture answer' }
  ] })
} else if (args.includes('profile') && args.includes('list')) {
  output({ success:true, profiles:[{ profile:'corp:user', corpName:'测试公司', userName:'Alice' }] })
} else if (args.includes('bot') && args.includes('list')) {
  output({ bots:[{ name:'FakeBot' }, { name:'OtherBot' }] })
} else if (args.includes('+my-groups')) {
  output({ complete:true, groups:[
    { conversationId:'cid', name:'测试群一', memberCount:2 },
    { conversationId:'cid2', name:'测试群二', memberCount:3 }
  ] })
} else if (args.includes('list-all-conversations')) {
  output({ conversationList:[
    { openConversationId:'cid', title:'测试群一', memberCount:2, singleChat:false, lastMsgCreateAt:'2026-12-15T10:00:00+08:00' },
    { openConversationId:'cid2', title:'测试群二', memberCount:3, singleChat:false, lastMsgCreateAt:'2026-12-16T12:00:00+08:00' },
    { openConversationId:'direct', title:'单聊', singleChat:true, lastMsgCreateAt:'2026-12-16T13:00:00+08:00' },
    { openConversationId:'direct-recent', title:'单聊联系人', singleChat:true, groupType:'SINGLE_CHAT', lastMsgCreateAt:'2026-12-16T14:00:00+08:00' }
  ] })
} else if (args.includes('+friend-list')) {
  output({ friends:[{ nick:'测试联系人', openDingTalkId:'alice' }] })
} else if (args.includes('get-self')) {
  output([{ orgEmployeeModel: { userId:'me', openDingTalkId:'me-open', depts:[{ deptId: 7, deptName: '测试部门' }] } }])
} else if (args.includes('list-children')) {
  output([])
} else if (args.includes('list-members')) {
  output({ deptUserList: [{ userInfo: { name: 'Colleague', userId: 'u-col' } }] })
} else if (args.includes('contact') && args.includes('user') && args.includes('search')) {
  const query = value('--query')
  output(query === '测试联系人'
    ? [{ name:'测试联系人', nick:'Bob', openDingTalkId:'bob', title:'测试工程师', userId:'u-bob' }]
    : query === '单聊联系人'
      ? [{ name:'单聊联系人', nick:'单聊联系人', openDingTalkId:'recent-1', title:'销售' }]
      : [{ name:'Colleague', nick:'Colleague 测试同事', openDingTalkId:'colleague', title:'产品经理', userId:'u-col' }])
} else if (args.includes('+chat-search')) {
  output({ chats:[{ openConversationId:'cid-search', name:'搜索群', memberCount:4 }] })
} else if (args.includes('+search-user')) {
  output({ users:[{ name:'测试联系人', nick:'Bob', openDingTalkId:'bob', title:'测试工程师' }] })
} else if (args.includes('+chat-members-list')) {
  output({ users:[{ name:'Alice', openDingTalkId:'alice', role:'成员' }] })
} else {
  process.exit(1)
}
`
  await writeFile(binary, source)
  await chmod(binary, 0o700)
  const config: any = {
    profile: 'corp:user', dwsPath: binary, orcaPath: binary, timeoutSeconds: 30,
    rules: [
      {
        id: 'one', name: 'multi group', enabled: true, kind: 'group', targets: ['cid', 'cid2'],
        bot: 'FakeBot', prefix: '#ai ', allowedSenders: 'alice', mode: 'review',
        sessionMode: 'continuous', replyPrompt: '回答保持简短'
      },
      {
        id: 'wild', name: 'all groups', enabled: true, kind: 'all-group', targets: [],
        bot: 'OtherBot', prefix: '#ai ', allowedSenders: '', mode: 'review',
        sessionMode: 'single', replyPrompt: ''
      },
      {
        id: 'direct', name: 'direct auto', enabled: true, kind: 'sender', targets: ['alice'],
        bot: 'FakeBot', prefix: '#ai ', allowedSenders: '', mode: 'auto',
        sessionMode: 'single', replyPrompt: ''
      }
    ]
  }
  const host = mockHost({ storage: { config } })
  const worker = await mountWorker(main, { host })
  try {
    const fast: any = await worker.request('bridge.inspect', { profile: 'corp:user', fast: true })
    assert.equal(fast.partial, true)
    assert.deepEqual(fast.people, [{ id: 'alice', name: '测试联系人', source: 'friend' }])
    const inspected: any = await worker.request('bridge.inspect', { profile: 'corp:user' })
    assert.equal(inspected.partial, false)
    assert.deepEqual(inspected.profiles, [{ value: 'corp:user', label: '测试公司 / Alice' }])
    assert.deepEqual(inspected.bots, ['FakeBot', 'OtherBot'])
    assert.deepEqual(inspected.groups, [
      { id: 'cid2', name: '测试群二', memberCount: 3, lastMessageAt: '2026-12-16T12:00:00+08:00' },
      { id: 'cid', name: '测试群一', memberCount: 2, lastMessageAt: '2026-12-15T10:00:00+08:00' }
    ])
    assert.deepEqual(inspected.people, [
      { id: 'recent-1', name: '单聊联系人', detail: '销售', source: 'recent' },
      { id: 'colleague', name: 'Colleague 测试同事', detail: '产品经理', source: 'company' },
      { id: 'alice', name: '测试联系人', source: 'friend' }
    ])
    const cached: any = await worker.request('bridge.inspect', { profile: 'corp:user' })
    assert.equal(cached.partial, false)
    assert.deepEqual(cached.people, inspected.people)
    assert.deepEqual(inspected.issues, [])

    const searchedGroups: any = await worker.request('bridge.searchGroups', { profile: 'corp:user', query: '搜索' })
    assert.deepEqual(searchedGroups.groups, [{ id: 'cid-search', name: '搜索群', memberCount: 4 }])
    const searchedUsers: any = await worker.request('bridge.searchUsers', { profile: 'corp:user', query: '测试联系人' })
    assert.deepEqual(searchedUsers.people, [{ id: 'bob', name: '测试联系人', detail: '测试工程师', source: 'company' }])
    const members: any = await worker.request('bridge.listMembers', { profile: 'corp:user', groupId: 'cid' })
    assert.deepEqual(members.people, [{ id: 'alice', name: 'Alice', detail: '成员', source: 'group' }])

    await worker.request('bridge.simulate', { ruleId: 'one', content: '本地自测' })
    let simulationState: any
    await waitUntil(async () => {
      simulationState = await worker.request('bridge.state')
      const job = simulationState.jobs.find((item: any) => item.simulated)
      return job?.status === 'review'
    })
    const firstSimulation = simulationState.jobs.find((item: any) => item.simulated)
    assert.equal(firstSimulation.answer, 'fixture answer')
    assert.equal(firstSimulation.question, '本地自测')
    assert.equal(firstSimulation.hasSession, true)
    assert.equal(firstSimulation.sessionMapped, false)
    assert.equal(simulationState.counts.review >= 1, true)
    let sendLines = (await readFile(binary + '.send', 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    assert.equal(sendLines[0].args[sendLines[0].args.indexOf('--chat') + 1], 'new')
    assert.match(sendLines[0].text, /回复要求（由规则配置）：\n回答保持简短/)
    assert.match(sendLines[0].text, /用户问题：\n本地自测/)

    let listenerFileExists = true
    try { await readFile(binary + '.listeners') } catch { listenerFileExists = false }
    assert.equal(listenerFileExists, false)
    let replyExists = true
    try { await readFile(binary + '.reply') } catch { replyExists = false }
    assert.equal(replyExists, false)

    await worker.request('bridge.approve', { id: firstSimulation.id, answer: '模拟审核通过' })
    const simulatedDone: any = await worker.request('bridge.state')
    assert.equal(simulatedDone.jobs.find((item: any) => item.id === firstSimulation.id).status, 'simulated')
    replyExists = true
    try { await readFile(binary + '.reply') } catch { replyExists = false }
    assert.equal(replyExists, false)

    const resetState: any = await worker.request('bridge.resetSession', { jobId: firstSimulation.id })
    assert.equal(resetState.jobs.find((item: any) => item.id === firstSimulation.id).hasSession, false)
    await worker.request('bridge.simulate', { ruleId: 'one', content: '重置后的新对话' })
    await waitUntil(async () => {
      const state: any = await worker.request('bridge.state')
      const second = state.jobs.find((item: any) => item.simulated && item.id !== firstSimulation.id)
      return Boolean(second) && second.status === 'review'
    })
    sendLines = (await readFile(binary + '.send', 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    assert.equal(sendLines[1].args[sendLines[1].args.indexOf('--chat') + 1], 'new')

    await worker.request('bridge.simulate', { ruleId: 'one', content: '复用连续会话' })
    let afterThirdSimulation: any
    await waitUntil(async () => {
      afterThirdSimulation = await worker.request('bridge.state')
      const simulated = afterThirdSimulation.jobs.filter((item: any) => item.simulated)
      const pendingSimulations = simulated.filter((item: any) => item.id !== firstSimulation.id)
      return simulated.length === 3 && pendingSimulations.length === 2 &&
        pendingSimulations.every((item: any) => item.status === 'review')
    })
    sendLines = (await readFile(binary + '.send', 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    assert.equal(sendLines[2].args[sendLines[2].args.indexOf('--chat') + 1], 'new', '每轮本地自测使用独立模拟会话，不写入真实会话上下文')

    await worker.request('bridge.start')
    let state: any
    await waitUntil(async () => {
      state = await worker.request('bridge.state')
      const real = state.jobs.filter((item: any) => !item.simulated)
      return real.length === 4 && real.every((item: any) => ['review', 'sent'].includes(item.status)) &&
        state.listeners.one === 'ready' && state.listeners.wild === 'ready' &&
        state.listeners.direct === 'ready'
    })
    const realJobs = state.jobs.filter((job: any) => !job.simulated)
    assert.deepEqual(realJobs.map((job: any) => job.conversation).sort(), ['cid', 'cid-other', 'cid2', 'direct-alice'])
    assert.equal(realJobs.filter((job: any) => job.status === 'review').length, 3)
    assert.equal(realJobs.filter((job: any) => job.status === 'sent').length, 1)
    const autoJob = realJobs.find((job: any) => job.status === 'sent')
    assert.equal(autoJob.conversation, 'direct-alice')
    assert.equal(autoJob.sessionMapped, false)
    assert.equal(realJobs.find((job: any) => job.conversation === 'cid').sessionMapped, true)
    assert.equal(realJobs.find((job: any) => job.conversation === 'cid-other').sessionMapped, false)
    const autoReply = JSON.parse(await readFile(binary + '.reply', 'utf8'))
    assert.equal(autoReply.text, '【AI助手回复，非本人】\nfixture answer')
    assert.equal(autoReply.args[autoReply.args.indexOf('--message-id') + 1], 'msg-sender')

    const listenerCalls = (await readFile(binary + '.listeners', 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    assert.equal(listenerCalls.length, 4)
    assert.deepEqual(listenerCalls.map((args: string[]) => args[args.indexOf('--kind') + 1]).sort(),
      ['all-group', 'group', 'group', 'sender'])
    const chats = listenerCalls
      .filter((args: string[]) => args.includes('--chat-id'))
      .map((args: string[]) => args[args.indexOf('--chat-id') + 1])
      .sort()
    assert.deepEqual(chats, ['cid', 'cid2'])
    assert.ok(listenerCalls.some((args: string[]) => args.includes('--open-dingtalk-id') &&
      args[args.indexOf('--open-dingtalk-id') + 1] === 'alice'))
    assert.ok(listenerCalls.every((args: string[]) => args[args.indexOf('--format') + 1] === 'ndjson' && !args.includes('--flatten')))
    await waitUntil(async () => {
      const current: any = await worker.request('bridge.state')
      const diagnostics = current.diagnostics || []
      return diagnostics.some((entry: any) => entry.reason.includes('白名单') && entry.reason.includes('multi group')) &&
        diagnostics.every((entry: any) => !entry.reason.includes('；'))
    })
    assert.equal(host.calls.filter(call => call.method === 'notifications.show').length, 3)
    assert.ok(host.calls
      .filter(call => call.method === 'statusBar.update')
      .some(call => {
        const params = call.params as any
        return params?.text?.includes('待审核') && params?.tone === 'accent'
      }))

    const targetJob = realJobs.find((job: any) => job.conversation === 'cid')
    await worker.request('bridge.approve', { id: targetJob.id, answer: 'reviewed answer' })
    const receipt = JSON.parse(await readFile(binary + '.reply', 'utf8'))
    assert.equal(receipt.text, '【AI助手回复，非本人】\nreviewed answer')
    assert.equal(receipt.args[receipt.args.indexOf('--message-id') + 1], 'msg-cid')
    assert.ok(!receipt.args.includes('--group'))
    const finalState: any = await worker.request('bridge.state')
    assert.equal(finalState.jobs.find((job: any) => job.id === targetJob.id).status, 'sent')

    const nextConfig = {
      ...config,
      rules: [
        { ...config.rules[0], targets: ['cid'] },
        { ...config.rules[1], enabled: false },
        { ...config.rules[2], enabled: false }
      ]
    }
    const saved: any = await worker.request('bridge.save', nextConfig)
    assert.equal(saved.running, true)
    assert.equal(saved.jobs.length, state.jobs.length)
    assert.match(saved.notice, /配置已保存/)
    await waitUntil(async () => {
      const current: any = await worker.request('bridge.state')
      return current.listeners.one === 'ready' && /增量更新/.test(current.notice)
    })
    await delay(80)
    const callsAfterScopeChange = (await readFile(binary + '.listeners', 'utf8')).trim().split('\n')
    assert.equal(callsAfterScopeChange.length, 4, 'kept scope is not restarted')
    const afterHotSave: any = await worker.request('bridge.state')
    assert.equal(afterHotSave.jobs.filter((job: any) => !job.simulated).length, 4)
    assert.equal(afterHotSave.jobs.find((job: any) => job.id === targetJob.id).status, 'sent')

    const promptOnly = {
      ...nextConfig,
      rules: [{ ...nextConfig.rules[0], replyPrompt: '新的回复要求', prefix: '#ai, #ask ', allowedSenders: 'alice', mode: 'review', sessionMode: 'continuous' }]
    }
    const hotSaved: any = await worker.request('bridge.save', promptOnly)
    assert.match(hotSaved.notice, /热更新，无需重启/)
    await delay(80)
    assert.equal((await readFile(binary + '.listeners', 'utf8')).trim().split('\n').length, 4, 'prompt-only change restarts nothing')

    const extraTarget = {
      ...promptOnly,
      rules: [{ ...promptOnly.rules[0], targets: ['cid', 'cid2'] }]
    }
    const added: any = await worker.request('bridge.save', extraTarget)
    assert.match(added.notice, /增量更新/)
    await waitUntil(async () => {
      const current: any = await worker.request('bridge.state')
      return current.listeners.one === 'ready' &&
        (await readFile(binary + '.listeners', 'utf8')).trim().split('\n').length === 5
    })
    const removedScope = {
      ...extraTarget,
      rules: [{ ...extraTarget.rules[0], targets: ['cid'] }]
    }
    await worker.request('bridge.save', removedScope)
    await delay(120)
    assert.equal((await readFile(binary + '.listeners', 'utf8')).trim().split('\n').length, 5, 'removing a scope does not spawn')
    const afterRemoval: any = await worker.request('bridge.state')
    assert.equal(afterRemoval.running, true)
    assert.equal(afterRemoval.listeners.one, 'ready')

    await worker.request('bridge.stop')
    const stopped: any = await worker.request('bridge.state')
    assert.equal(stopped.running, false)
  } finally {
    await worker.deactivate()
    await rm(directory, { recursive: true, force: true })
  }
})
