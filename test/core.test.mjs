import test from 'node:test'
import assert from 'node:assert/strict'
import {
  defaults, validateConfig, migrateLegacyConfig, scopesForRule, groupRulesByScope, listenerArgs,
  unwrapEvent, normalizeEvent, acceptEvent, matchPrefix, buildSimulationEvent, sessionKey, jobKey,
  replyArgs, findAnswer, findTranscriptAnswer, findTranscriptFailure, deliveryConfirmed, normalizeProfiles, normalizeBots,
  normalizeGroups, mergeGroupOptions, normalizePeople, parseIdList, parsePrefixes, MAX_PREFIXES,
  evaluateEvent, profileAuthState, reconnectDelayMs, RECONNECT_DELAYS_MS, MAX_RECONNECT_FAILURES
} from '../src/core.mjs'

const rule = {
  id: 'one', name: 'test', enabled: true, kind: 'group', targets: ['cid'],
  bot: 'Bot', prefix: '#ai ', allowedSenders: 'alice,bob', mode: 'review',
  sessionMode: 'continuous', replyPrompt: ''
}
const event = {
  type: 'user_im_message_receive_group', message_id: 'msg', conversation_id: 'cid',
  sender_open_dingtalk_id: 'alice', content: '#ai hello'
}

test('configuration migrates legacy targets and validates explicit scopes', () => {
  const base = { ...defaults, profile: 'corp:user', rules: [rule] }
  assert.equal(validateConfig(base).rules[0].targets[0], 'cid')
  assert.equal('workdir' in validateConfig({ ...base, workdir: '/tmp' }), false)

  const legacy = migrateLegacyConfig({
    ...base,
    workdir: '/tmp',
    rules: [
      { ...rule, targets: undefined, target: 'cid' },
      { ...rule, id: 'allg', targets: [], kind: 'group' },
      { ...rule, id: 'alld', targets: [], kind: 'sender' }
    ]
  })
  const validatedLegacy = validateConfig(legacy)
  assert.deepEqual(validatedLegacy.rules[0].targets, ['cid'])
  assert.equal(validatedLegacy.rules[0].sessionMode, 'continuous')
  assert.equal(validatedLegacy.rules[0].replyPrompt, '')
  assert.equal(validatedLegacy.rules[1].kind, 'all-group')
  assert.deepEqual(validatedLegacy.rules[1].targets, [])
  assert.equal(validatedLegacy.rules[2].kind, 'all-direct')
  assert.deepEqual(validatedLegacy.rules[2].targets, [])

  assert.deepEqual(validateConfig({ ...base, rules: [{ ...rule, allowedSenders: '' }] }).rules[0].allowedSenders, '')
  assert.equal(validateConfig({ ...base, rules: [{ ...rule, kind: 'at-me', targets: [], prefix: '' }] }).rules[0].prefix, '')
  assert.deepEqual(validateConfig({ ...base, rules: [{ ...rule, kind: 'sender', targets: ['alice'], allowedSenders: 'ignored' }] }).rules[0].allowedSenders, '')
  assert.equal(validateConfig({ ...base, rules: [{ ...rule, sessionMode: 'single', replyPrompt: '只给结论' }] }).rules[0].replyPrompt, '只给结论')

  assert.throws(() => validateConfig({ ...base, profile: '' }))
  assert.throws(() => validateConfig({ ...base, rules: [rule, rule] }))
  assert.throws(() => validateConfig({ ...base, rules: [{ ...rule, targets: [] }] }), /指定群聊/)
  assert.throws(() => validateConfig({ ...base, rules: [{ ...rule, kind: 'sender', targets: [] }] }), /指定发送人/)
  assert.throws(() => validateConfig({ ...base, rules: [{ ...rule, targets: Array.from({ length: 21 }, (_, i) => `cid-${i}`) }] }))
  assert.throws(() => validateConfig({ ...base, rules: [{ ...rule, kind: 'group', prefix: '' }] }))
  assert.throws(() => validateConfig({ ...base, rules: [{ ...rule, kind: 'all-group', prefix: '' }] }))
  assert.throws(() => validateConfig({ ...base, rules: [{ ...rule, sessionMode: 'other' }] }))
  assert.throws(() => validateConfig({ ...base, rules: [{ ...rule, replyPrompt: 'a'.repeat(1001) }] }))
  assert.throws(() => validateConfig({ ...base, rules: [{ ...rule, replyPrompt: 'a\0b' }] }))
  assert.throws(() => validateConfig({ ...base, labels: { bad: 'x\ny' } }))
  assert.throws(() => validateConfig({
    ...base,
    rules: [
      { ...rule, id: 'a', targets: Array.from({ length: 20 }, (_, i) => `cid-${i}`) },
      { ...rule, id: 'b', targets: ['cid-extra'] }
    ]
  }), /同时最多监听/)

  const withDefaults = validateConfig(base)
  assert.equal(withDefaults.notifyReview, true)
  assert.equal(withDefaults.notifyAlerts, true)
  assert.equal(withDefaults.autoStart, false)
  assert.equal(withDefaults.autoCooldownSeconds, 0)
  assert.equal(withDefaults.autoDailyLimit, 0)
  const tuned = validateConfig({ ...base, notifyReview: false, notifyAlerts: false, autoStart: true, autoCooldownSeconds: 60, autoDailyLimit: 10 })
  assert.equal(tuned.notifyReview, false)
  assert.equal(tuned.autoStart, true)
  assert.equal(tuned.autoCooldownSeconds, 60)
  assert.equal(tuned.autoDailyLimit, 10)
  assert.throws(() => validateConfig({ ...base, notifyReview: 'yes' }))
  assert.throws(() => validateConfig({ ...base, autoStart: 1 }))
  assert.throws(() => validateConfig({ ...base, autoCooldownSeconds: -1 }))
  assert.throws(() => validateConfig({ ...base, autoCooldownSeconds: 86401 }))
  assert.throws(() => validateConfig({ ...base, autoDailyLimit: 1.5 }))
  assert.throws(() => validateConfig({ ...base, autoDailyLimit: 10001 }))
})

test('event evaluation reports why a message was ignored and reconnect backoff follows the schedule', () => {
  assert.equal(evaluateEvent({ ...rule, allowedSenders: 'eve' }, event).reason, 'whitelist')
  assert.equal(evaluateEvent(rule, { ...event, content: '#aihello' }).reason, 'prefix')
  assert.equal(evaluateEvent(rule, { ...event, messageAiSendFlag: 'dws' }).reason, 'ai-tag')
  assert.equal(evaluateEvent(rule, { ...event, conversation_id: 'other' }).reason, 'scope')
  assert.equal(evaluateEvent(rule, { ...event, type: 'user_im_message_receive_at' }).reason, 'type')
  assert.equal(evaluateEvent({ ...rule, enabled: false }, event).reason, 'disabled')
  assert.equal(evaluateEvent(rule, event).accepted, 'hello')
  assert.equal(evaluateEvent(rule, event).reason, null)

  assert.deepEqual(RECONNECT_DELAYS_MS, [3000, 10000, 30000, 60000])
  assert.equal(MAX_RECONNECT_FAILURES, 5)
  assert.equal(reconnectDelayMs(1), 3000)
  assert.equal(reconnectDelayMs(2), 10000)
  assert.equal(reconnectDelayMs(3), 30000)
  assert.equal(reconnectDelayMs(4), 60000)
  assert.equal(reconnectDelayMs(5), 60000)
  assert.equal(reconnectDelayMs(0), 3000)
})

test('explicit group, all-group, sender, all-direct and at-me semantics work', () => {
  const multi = { ...rule, targets: ['cid', 'cid2'] }
  assert.equal(acceptEvent(multi, event), 'hello')
  assert.equal(acceptEvent(multi, { ...event, conversation_id: 'cid2' }), 'hello')
  assert.equal(acceptEvent(multi, { ...event, conversation_id: 'other' }), null)

  const allGroup = { ...rule, kind: 'all-group', targets: [], allowedSenders: '' }
  assert.equal(acceptEvent(allGroup, {
    ...event, type: 'user_im_message_receive_group_all', conversation_id: 'any', sender_open_dingtalk_id: 'anyone'
  }), 'hello')
  assert.equal(acceptEvent({ ...allGroup, allowedSenders: 'alice' }, { ...event, sender_open_dingtalk_id: 'eve' }), null)

  const sender = { ...rule, kind: 'sender', targets: ['alice', 'bob'], allowedSenders: '' }
  assert.equal(acceptEvent(sender, {
    ...event, type: 'user_im_message_receive_user', sender_open_dingtalk_id: 'bob', conversation_id: 'direct-1'
  }), 'hello')
  assert.equal(acceptEvent(sender, {
    ...event, type: 'user_im_message_receive_user', sender_open_dingtalk_id: 'eve', conversation_id: 'direct-1'
  }), null)

  const allDirect = { ...rule, kind: 'all-direct', targets: [], allowedSenders: '' }
  assert.equal(acceptEvent(allDirect, {
    ...event, type: 'user_im_message_receive_o2o_all', sender_open_dingtalk_id: 'eve', conversation_id: 'direct-2'
  }), 'hello')

  const atMe = { ...rule, kind: 'at-me', targets: [], prefix: '', allowedSenders: '' }
  assert.equal(acceptEvent(atMe, {
    ...event, type: 'user_im_message_receive_at', content: '请处理一下'
  }), '请处理一下')
  const limitedAtMe = { ...atMe, targets: ['cid'] }
  assert.equal(acceptEvent(limitedAtMe, { ...event, type: 'user_im_message_receive_at', content: '请处理' }), '请处理')
  const prefixedAtMe = { ...atMe, kind: 'at-me', targets: ['cid'], prefix: '#ai ', allowedSenders: '' }
  assert.equal(acceptEvent(prefixedAtMe, {
    ...event, type: 'user_im_message_receive_at', conversation_id: 'cid',
    content: '@Alice Chen #ai 帮我查一下'
  }), '帮我查一下')
  assert.equal(acceptEvent(prefixedAtMe, {
    ...event, type: 'user_im_message_receive_at', conversation_id: 'cid',
    content: '@Alice Chen 普通闲聊'
  }), null)
  assert.equal(acceptEvent(limitedAtMe, {
    ...event, type: 'user_im_message_receive_at', conversation_id: 'cid2', content: '请处理'
  }), null)
})

test('prefix matching is case-insensitive and separator-tolerant without glued matches', () => {
  assert.equal(matchPrefix('#ai hello', '#ai '), 'hello')
  assert.equal(matchPrefix('#AI：hello', '#ai '), 'hello')
  assert.equal(matchPrefix('#ai,hello', '#ai '), 'hello')
  assert.equal(matchPrefix('#ai\nhello', '#ai '), 'hello')
  assert.equal(matchPrefix('  #ai    hello', '#ai'), 'hello')
  assert.equal(matchPrefix('#aihello', '#ai'), null)
  assert.equal(matchPrefix('hello #ai world', '#ai'), null)
  assert.equal(matchPrefix('【AI助手回复，非本人】\n#ai loop', '#ai'), null)
  assert.equal(matchPrefix('hello', ''), 'hello')
  assert.equal(matchPrefix('   ', ''), null)
  assert.equal(acceptEvent(rule, { ...event, content: '#AI：你好' }), '你好')
  assert.equal(acceptEvent(rule, { ...event, content: '#aihello' }), null)
})

test('multiple trigger prefixes parse, validate and match longest first', () => {
  assert.deepEqual(parsePrefixes('#ai, /bot，帮我、@AI; #AI'), ['#ai', '/bot', '帮我', '@AI'])
  assert.deepEqual(parsePrefixes(' , ； '), [])
  assert.deepEqual(parsePrefixes(null), [])
  const base = { ...defaults, profile: 'corp:user', rules: [{ ...rule, prefix: '#ai, /bot，帮我' }] }
  assert.equal(validateConfig(base).rules[0].prefix, '#ai, /bot，帮我')
  assert.throws(() => validateConfig({
    ...base,
    rules: [{ ...rule, prefix: Array.from({ length: MAX_PREFIXES + 1 }, (_, i) => `/p${i}`).join(',') }]
  }), /最多|超过/)
  assert.equal(matchPrefix('/bot 查一下', '#ai, /bot，帮我'), '查一下')
  assert.equal(matchPrefix('帮我总结', '#ai, /bot，帮我'), '总结')
  assert.equal(matchPrefix('#ai-pro hello', '#ai, #ai-pro'), 'hello')
  assert.equal(matchPrefix('#aihello', '#ai, /bot'), null)
  assert.equal(acceptEvent({ ...rule, prefix: '#ai, /bot' }, { ...event, content: '/BOT：你好' }), '你好')
  const atEvent = {
    ...event, type: 'user_im_message_receive_at', content: '@小助手 /bot 帮忙看下'
  }
  assert.equal(acceptEvent({ ...rule, kind: 'at-me', targets: [], prefix: '#ai, /bot' }, atEvent), '帮忙看下')
  assert.equal(buildSimulationEvent({ ...rule, prefix: '/bot, #ai' }, 'hello').content, '/bot hello')
})

test('only precise sender, conversation, prefix and AI marker rules pass', () => {
  assert.equal(acceptEvent(rule, event), 'hello')
  for (const patch of [
    { sender_open_dingtalk_id: 'eve' }, { conversation_id: 'other' },
    { type: 'user_im_message_recall' }, { content: 'hello #ai x' },
    { message_id: '' }, { content: '【AI助手回复，非本人】\n#ai loop' },
    { content: '  【AI助手回复，非本人】\n#ai loop' },
    { messageAiSendFlag: true }, { messageAiSendFlag: 'true' }, { messageAiSendFlag: 1 }
  ]) assert.equal(acceptEvent(rule, { ...event, ...patch }), null)
})

test('wrapped and camelCase events normalize to the DWS field names', () => {
  const camel = {
    type: 'user_im_message_receive_group', messageId: 'msg', conversationId: 'cid',
    senderOpenDingTalkId: 'alice', text: '#ai hello'
  }
  assert.equal(acceptEvent(rule, camel), 'hello')
  assert.equal(acceptEvent(rule, { data: JSON.stringify(camel) }), 'hello')
  assert.equal(acceptEvent(rule, { data: camel }), 'hello')
  assert.equal(normalizeEvent({ data: camel }).message_id, 'msg')
  assert.equal(unwrapEvent({ data: '{"type":"wrapped"}' }).type, 'wrapped')
  assert.equal(jobKey('a', camel), jobKey('a', event))
})

test('scopes create listeners per target and share identical scopes', () => {
  const multi = { ...rule, targets: ['cid', 'cid2'] }
  const sharing = { ...multi, id: 'two', targets: ['cid'], bot: 'Other' }
  const allGroup = { ...rule, id: 'allg', kind: 'all-group', targets: [], allowedSenders: '' }
  const sender = { ...rule, id: 'send', kind: 'sender', targets: ['alice', 'bob'], allowedSenders: '' }
  const allDirect = { ...rule, id: 'direct', kind: 'all-direct', targets: [], allowedSenders: '' }
  const atMe = { ...rule, id: 'at', kind: 'at-me', targets: ['cid'], prefix: '', allowedSenders: '' }
  const groups = groupRulesByScope([multi, sharing, allGroup, sender, allDirect, atMe])

  assert.equal(groups.length, 7)
  const cid = groups.find(group => group.key === 'group:cid')
  const cid2 = groups.find(group => group.key === 'group:cid2')
  assert.deepEqual(cid.ruleIds, ['one', 'two'])
  assert.deepEqual(cid2.ruleIds, ['one'])

  const groupArgs = listenerArgs({ profile: 'corp:user' }, cid)
  assert.equal(groupArgs[groupArgs.indexOf('--kind') + 1], 'group')
  assert.equal(groupArgs[groupArgs.indexOf('--chat-id') + 1], 'cid')
  assert.equal(groupArgs[groupArgs.indexOf('--format') + 1], 'ndjson')
  assert.ok(!groupArgs.includes('--flatten'))

  const allGroupArgs = listenerArgs({ profile: 'corp:user' }, groups.find(group => group.key === 'all-group'))
  assert.equal(allGroupArgs[allGroupArgs.indexOf('--kind') + 1], 'all-group')
  assert.ok(!allGroupArgs.includes('--chat-id'))

  const senderArgs = listenerArgs({ profile: 'corp:user' }, { listenKind: 'sender', target: 'alice' })
  assert.equal(senderArgs[senderArgs.indexOf('--kind') + 1], 'sender')
  assert.equal(senderArgs[senderArgs.indexOf('--open-dingtalk-id') + 1], 'alice')

  const directArgs = listenerArgs({ profile: 'corp:user' }, { listenKind: 'all-direct', target: '' })
  assert.equal(directArgs[directArgs.indexOf('--kind') + 1], 'all-direct')
  assert.ok(!directArgs.includes('--open-dingtalk-id'))

  const atArgs = listenerArgs({ profile: 'corp:user' }, groups.find(group => group.key === 'at-me'))
  assert.equal(atArgs[atArgs.indexOf('--kind') + 1], 'at-me')
  assert.deepEqual(scopesForRule(allGroup).map(scope => scope.key), ['all-group'])
  assert.deepEqual(scopesForRule(sender).map(scope => scope.key), ['sender:alice', 'sender:bob'])
})

test('simulation events cover all explicit scopes and never bypass validation', () => {
  const groupEvent = buildSimulationEvent({ ...rule, targets: ['cid', 'cid2'], allowedSenders: 'alice' }, 'hello')
  assert.equal(groupEvent.type, 'user_im_message_receive_group')
  assert.equal(groupEvent.conversation_id, 'cid')
  assert.equal(groupEvent.sender_open_dingtalk_id, 'alice')
  assert.equal(groupEvent.content, '#ai hello')
  assert.equal(acceptEvent(rule, groupEvent), 'hello')

  const prefixed = buildSimulationEvent(rule, '#ai already prefixed')
  assert.equal(prefixed.content, '#ai already prefixed')

  const allGroup = buildSimulationEvent({ ...rule, kind: 'all-group', targets: [], allowedSenders: '' }, 'hello')
  assert.equal(allGroup.type, 'user_im_message_receive_group_all')
  assert.match(allGroup.conversation_id, /^sim-group-one$/)

  const sender = { ...rule, kind: 'sender', targets: ['alice', 'bob'], allowedSenders: '' }
  const senderEvent = buildSimulationEvent(sender, 'hello')
  assert.equal(senderEvent.type, 'user_im_message_receive_user')
  assert.equal(senderEvent.sender_open_dingtalk_id, 'alice')
  assert.throws(() => buildSimulationEvent({ ...sender, targets: [] }, 'hello'))

  const allDirect = buildSimulationEvent({ ...rule, kind: 'all-direct', targets: [], allowedSenders: '' }, 'hello')
  assert.equal(allDirect.type, 'user_im_message_receive_o2o_all')

  const atMe = buildSimulationEvent({ ...rule, kind: 'at-me', targets: ['cid'], prefix: '', allowedSenders: '' }, 'hello')
  assert.equal(atMe.type, 'user_im_message_receive_at')
  assert.equal(atMe.conversation_id, 'cid')
  assert.equal(acceptEvent({ ...rule, kind: 'at-me', targets: ['cid'], prefix: '', allowedSenders: '' }, atMe), 'hello')
  assert.throws(() => buildSimulationEvent({ ...rule, enabled: false }, 'hello'))
})

test('dedup is account scoped and sessions isolate users, bots and groups', () => {
  assert.notEqual(jobKey('a', event), jobKey('b', event))
  const job = { profile: 'a', ruleId: 'one', bot: 'Bot', conversation: 'cid', sender: 'alice' }
  for (const patch of [{ sender: 'bob' }, { conversation: 'different' }, { bot: 'Other' }, { profile: 'b' }, { ruleId: 'two' }]) {
    assert.notEqual(sessionKey(job), sessionKey({ ...job, ...patch }))
  }
})

test('answers must match both request and exact chat', () => {
  const row = {
    type: 'status', thread_id: 'req', from_handle: 'orca_session_id:chat',
    payload: JSON.stringify({ requestId: 'req', botAnswer: {} }), body: 'answer'
  }
  assert.equal(findAnswer([row], 'req', 'chat'), 'answer')
  assert.equal(findAnswer([row], 'other', 'chat'), null)
  assert.equal(findAnswer([row], 'req', 'another'), null)
  assert.equal(findAnswer([{ ...row, payload: '{}' }], 'req', 'chat'), null)
})

test('transcript fallback matches the request and waits for a finished turn', () => {
  const entries = [
    { kind: 'message', role: 'user', text: 'old request msg_old' },
    { kind: 'message', role: 'assistant', text: 'old answer' },
    { kind: 'message', role: 'user', text: 'new request msg_new' },
    { kind: 'tool', name: 'shell', state: 'failed' },
    { kind: 'message', role: 'assistant', text: 'new answer' }
  ]
  assert.equal(findTranscriptAnswer({ state: 'done', entries }, 'msg_new'), 'new answer')
  assert.equal(findTranscriptAnswer({ state: 'working', entries }, 'msg_new'), null)
  assert.equal(findTranscriptAnswer({ state: 'done', entries }, 'msg_missing'), null)

  const failed = [
    { kind: 'message', role: 'user', text: 'request msg_failed' },
    { kind: 'error', text: "Codex couldn't finish this response. Open Details for more information." }
  ]
  assert.match(findTranscriptFailure({ state: 'done', entries: failed }, 'msg_failed'), /Codex couldn't finish/)
  assert.equal(findTranscriptFailure({ state: 'done', entries: failed }, 'msg_other'), null)
  assert.equal(findTranscriptFailure({ state: 'done', entries }, 'msg_new'), null)
})

test('reply uses exact source and stdin body with AI label enabled', () => {
  const args = replyArgs({ id: 'stable', profile: 'corp:user', conversation: 'cid', message: 'msg' })
  assert.ok(args.includes('--body-stdin'))
  assert.ok(args.includes('--ai-tag=true'))
  assert.ok(args.includes('--wait-delivery'))
  assert.ok(!args.includes('--group'))
  assert.equal(args[args.indexOf('--idempotency-key') + 1], 'stable')
  assert.equal(args[args.indexOf('--message-id') + 1], 'msg')
})

test('a task acceptance is not confirmed delivery', () => {
  assert.equal(deliveryConfirmed({ openTaskId: 'task' }), false)
  assert.equal(deliveryConfirmed({ deliveryStatus: 'unknown', messageId: 'id' }), false)
  assert.equal(deliveryConfirmed({ deliveryStatus: 'DELIVERED', messageId: 'id' }), true)
  assert.equal(deliveryConfirmed({ deliveryStatus: 'accepted', openMessageId: 'reply' }), true)
})

test('account, Bot, group and contact discovery accept real JSON shapes', () => {
  assert.deepEqual(normalizeProfiles({
    profiles: [
      { profile: 'corp:user', corpName: '公司', userName: 'Alice' },
      { corpId: 'corp2', userId: 'u2' },
      { profile: 'corp:user', corpName: '重复' }
    ]
  }), [
    { value: 'corp:user', label: '公司 / Alice' },
    { value: 'corp2:u2', label: '钉钉组织 / u2' }
  ])
  assert.deepEqual(normalizeBots({ bots: [{ name: '开发' }, { name: '开发' }, '评审'] }), ['开发', '评审'])
  assert.deepEqual(normalizeGroups({
    data: {
      chats: [
        {
          openConversationId: 'cid-1', title: '项目群', memberCount: 8,
          singleChat: false, lastMsgCreateAt: '2026-12-16T10:00:00+08:00'
        },
        { conversationId: 'cid-2', name: '测试群', memberCount: 2 },
        { openConversationId: 'cid-1', name: '重复群' },
        { openConversationId: 'direct-1', title: '单聊', singleChat: true }
      ]
    }
  }), [
    { id: 'cid-1', name: '项目群', memberCount: 8, lastMessageAt: '2026-12-16T10:00:00+08:00' },
    { id: 'cid-2', name: '测试群', memberCount: 2 }
  ])
  assert.deepEqual(normalizeGroups({
    conversationList: [{
      openConversationId: 'cid-atomic', title: '原子会话群', singleChat: false,
      lastMsgCreateAt: '2026-12-16T11:00:00+08:00'
    }, {
      openConversationId: 'cid-direct', title: '单聊', singleChat: true
    }]
  }), [{
    id: 'cid-atomic', name: '原子会话群', lastMessageAt: '2026-12-16T11:00:00+08:00'
  }])
  assert.deepEqual(mergeGroupOptions(
    [{ id: 'cid-1', name: '旧名', memberCount: 8 }, { id: 'cid-old', name: '无消息群' }],
    [
      { id: 'cid-1', name: '新名称', lastMessageAt: '2026-12-15T10:00:00+08:00' },
      { id: 'cid-2', name: '最近群', lastMessageAt: '2026-12-16T10:00:00+08:00' }
    ]
  ), [
    { id: 'cid-2', name: '最近群', lastMessageAt: '2026-12-16T10:00:00+08:00' },
    { id: 'cid-1', name: '新名称', memberCount: 8, lastMessageAt: '2026-12-15T10:00:00+08:00' },
    { id: 'cid-old', name: '无消息群' }
  ])
  assert.deepEqual(normalizePeople({
    users: [{ name: 'Bob', nick: 'Bob Example', openDingTalkId: 'id-1', role: '测试工程师' }],
    data: {
      friends: [
        { nick: '林澈', openDingTalkId: 'id-2' },
        { nick: '缺少开放 ID', userId: 'u3' },
        { openDingtalkId: 'id-1', name: '重复' }
      ]
    }
  }), [
    { id: 'id-1', name: 'Bob', detail: '测试工程师' },
    { id: 'id-2', name: '林澈' }
  ])
  assert.deepEqual(normalizePeople([
    { name: 'Sam Lin', nick: 'Sam Lin  林森', openDingTalkId: 'id-3', title: '测试工程师' }
  ], 'company'), [
    { id: 'id-3', name: 'Sam Lin 林森', detail: '测试工程师', source: 'company' }
  ])
  assert.deepEqual(normalizePeople({
    deptUserList: [{ userInfo: { name: '缺少开放 ID', userId: 'u4' } }]
  }), [])
  assert.deepEqual(parseIdList('a, b，c\n a、d'), ['a', 'b', 'c', 'd'])
})


test('discovery removes repeated comma-separated names', () => {
  assert.equal(normalizeGroups({ groups: [{ id: 'g', name: 'Alice,Alice，Bob' }] })[0].name, 'Alice，Bob')
})


test('conversation name discovery includes direct chats without adding them to group choices', async () => {
  const { normalizeConversationNames } = await import('../src/core.mjs')
  const result = { conversations: [{ conversationId: 'direct', title: 'Alice', singleChat: true }, { conversationId: 'group', title: 'Team' }] }
  assert.deepEqual(normalizeConversationNames(result), [{ id: 'direct', name: 'Alice' }, { id: 'group', name: 'Team' }])
  assert.deepEqual(normalizeGroups(result).map(item => item.id), ['group'])
})
