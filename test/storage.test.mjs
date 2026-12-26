import test from 'node:test'
import assert from 'node:assert/strict'
import { STORAGE_LIMITS, createRuntimeRepository, jsonBytes } from '../src/storage.mjs'

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

function memoryStorage(initial = {}) {
  const values = new Map(Object.entries(initial).map(([key, value]) => [key, clone(value)]))
  return {
    async get(key) {
      return values.has(key) ? clone(values.get(key)) : null
    },
    async set(key, value) {
      values.set(key, clone(value))
    },
    async delete(key) {
      values.delete(key)
    },
    async keys() {
      return [...values.keys()]
    },
    snapshot() {
      return Object.fromEntries([...values].map(([key, value]) => [key, clone(value)]))
    }
  }
}

function makeJob(id, patch = {}) {
  return {
    id,
    ruleId: 'one',
    ruleName: '测试规则',
    bot: '开发',
    profile: 'corp:user',
    conversation: 'cid',
    sender: 'alice',
    message: `msg-${id}`,
    question: '问题',
    answer: '',
    status: 'review',
    createdAt: '2026-12-16T00:00:00.000Z',
    ...patch
  }
}

function jobId(index) {
  return index.toString(16).padStart(64, '0')
}

test('stores jobs and dedupe chunks under Orca storage limits', async () => {
  const storage = memoryStorage()
  const repository = createRuntimeRepository(storage)
  const jobs = Array.from({ length: STORAGE_LIMITS.maxJobs }, (_, index) => makeJob(jobId(index), {
    status: index < STORAGE_LIMITS.maxUnfinished ? 'review' : 'sent',
    question: '问'.repeat(2500),
    answer: index < STORAGE_LIMITS.maxUnfinished ? '答'.repeat(2500) : '答'.repeat(2500)
  }))
  const seen = Array.from({ length: STORAGE_LIMITS.maxSeen }, (_, index) => jobId(index + 1000))
  const sessions = Object.fromEntries(Array.from({ length: 220 }, (_, index) => [jobId(index + 9000), `chat-${index}`]))

  await repository.save({ jobs, seen, sessions })
  const stored = storage.snapshot()
  const jobKeys = Object.keys(stored).filter(key => key.startsWith('job.'))
  const seenKeys = Object.keys(stored).filter(key => key.startsWith('seen.'))

  assert.equal(jobKeys.length, STORAGE_LIMITS.maxJobs)
  assert.equal(seenKeys.length, Math.ceil(STORAGE_LIMITS.maxSeen / STORAGE_LIMITS.seenChunkSize))
  assert.ok(stored['state.v2'])
  assert.equal(stored['state.v2'].jobIds.length, STORAGE_LIMITS.maxJobs)
  for (const value of Object.values(stored)) {
    assert.ok(jsonBytes(value) <= 256 * 1024)
  }
  assert.ok(Buffer.byteLength(JSON.stringify(stored, null, 2), 'utf8') < 5 * 1024 * 1024)

  const loaded = await createRuntimeRepository(storage).load()
  assert.equal(loaded.migrated, false)
  assert.equal(loaded.jobs.length, STORAGE_LIMITS.maxJobs)
  assert.equal(loaded.seen.length, STORAGE_LIMITS.maxSeen)
  assert.equal(Object.keys(loaded.sessions).length, STORAGE_LIMITS.maxSessions)
  assert.equal(loaded.jobs.filter(job => job.status === 'review').length, STORAGE_LIMITS.maxUnfinished)
  for (const job of loaded.jobs.filter(job => job.status === 'sent')) {
    assert.equal(job.historyTrimmed, true)
    assert.ok(jsonBytes(job.question) <= STORAGE_LIMITS.historyFieldJsonBytes)
    assert.ok(jsonBytes(job.answer) <= STORAGE_LIMITS.historyFieldJsonBytes)
  }
})

test('migrates legacy runtime into keyed storage and removes the old key', async () => {
  const storage = memoryStorage({
    runtime: {
      jobs: [{ id: 'old', status: 'sent', question: '旧问'.repeat(3000), answer: '旧答' }],
      sessions: { session: 'chat' },
      seen: ['dedupe']
    }
  })
  const repository = createRuntimeRepository(storage)
  const loaded = await repository.load()

  assert.equal(loaded.migrated, true)
  assert.equal(loaded.jobs[0].id, 'old')
  assert.equal(loaded.jobs[0].bot, '')
  assert.equal(loaded.jobs[0].answer, '旧答')
  assert.equal(loaded.jobs[0].historyTrimmed, true)
  assert.equal(loaded.sessions.session, 'chat')
  assert.deepEqual(loaded.seen, ['dedupe'])

  await repository.save(loaded)
  const stored = storage.snapshot()
  assert.equal(stored.runtime, undefined)
  assert.equal(stored['state.v2'].v, 2)
  assert.deepEqual(stored['job.old'].status, 'sent')
  assert.deepEqual(stored['seen.0'], ['dedupe'])

  const again = await createRuntimeRepository(storage).load()
  assert.equal(again.migrated, false)
  assert.equal(again.jobs[0].id, 'old')
  assert.deepEqual(again.seen, ['dedupe'])
})

test('removes orphan job and seen keys on load', async () => {
  const id = 'deadbeef'
  const state = { v: 2, jobIds: [id], seenChunks: 1, seenCount: 1, sessions: {} }
  const storage = memoryStorage({
    'state.v2': state,
    [`job.${id}`]: makeJob(id, { status: 'review' }),
    'job.orphan': makeJob('orphan'),
    'seen.0': ['a'],
    'seen.1': ['b']
  })
  const loaded = await createRuntimeRepository(storage).load()
  assert.equal(loaded.jobs.length, 1)
  assert.deepEqual(loaded.seen, ['a'])
  const keys = Object.keys(storage.snapshot())
  assert.ok(!keys.includes('job.orphan'))
  assert.ok(!keys.includes('seen.1'))
})

test('persists aggregation, media and sync fields without dropping them on load', async () => {
  const id = 'syncfields1'
  const storage = memoryStorage()
  await createRuntimeRepository(storage).save({
    jobs: [makeJob(id, {
      status: 'unknown',
      errorStage: 'timeout',
      sessionChat: 'chat-1',
      requestId: 'req-1',
      sourceMessageIds: ['m1', 'm2'],
      mediaRefs: [{ mediaId: '@img', messageId: 'm2', conversationId: 'cid', label: '图片消息' }],
      mediaFiles: ['/tmp/media/a.png'],
      mediaErrors: ['第 2 张截图：下载失败'],
      manualInterjection: true,
      reviewNote: '检测到人工插话'
    })],
    sessions: {},
    seen: []
  })
  const loaded = await createRuntimeRepository(storage).load()
  assert.equal(loaded.jobs.length, 1)
  assert.deepEqual(loaded.jobs[0].sourceMessageIds, ['m1', 'm2'])
  assert.equal(loaded.jobs[0].mediaRefs[0].mediaId, '@img')
  assert.equal(loaded.jobs[0].sessionChat, 'chat-1')
  assert.equal(loaded.jobs[0].requestId, 'req-1')
  assert.equal(loaded.jobs[0].manualInterjection, true)
  assert.equal(loaded.jobs[0].reviewNote, '检测到人工插话')
  assert.deepEqual(loaded.jobs[0].mediaErrors, ['第 2 张截图：下载失败'])
})

test('persists simulated jobs, readable names and simulated terminal status', async () => {
  const id = 'simulated1'
  const storage = memoryStorage()
  const repository = createRuntimeRepository(storage)
  await repository.save({
    jobs: [makeJob(id, {
      status: 'simulated',
      simulated: true,
      senderName: '模拟测试',
      conversationName: '测试群',
      question: '问'.repeat(3000),
      answer: '答'.repeat(3000)
    })],
    sessions: {},
    seen: []
  })
  const loaded = await createRuntimeRepository(storage).load()
  assert.equal(loaded.jobs.length, 1)
  assert.equal(loaded.jobs[0].status, 'simulated')
  assert.equal(loaded.jobs[0].simulated, true)
  assert.equal(loaded.jobs[0].senderName, '模拟测试')
  assert.equal(loaded.jobs[0].conversationName, '测试群')
  assert.equal(loaded.jobs[0].historyTrimmed, true)
})


test('persists bounded topic session pools alongside legacy session mappings', async () => {
  const storage = memoryStorage()
  const repository = createRuntimeRepository(storage)
  const pool = Array.from({ length: 10 }, (_, index) => ({
    chat: `chat-${index}`,
    updatedAt: new Date(Date.UTC(2026, 11, 19, 1, index)).toISOString(),
    title: `问题 ${index}`,
    question: `问题描述 ${index}`,
    issueKeys: [`DHRVI-${2000 + index}`],
    messageIds: Array.from({ length: 30 }, (_, msg) => `m-${index}-${msg}`),
    replyMessageIds: [`r-${index}`],
    lastReply: '回复摘要'
  }))
  await repository.save({
    jobs: [makeJob('topic-job', { sessionMode: undefined })],
    sessions: { legacy: 'chat-legacy' },
    sessionPools: { poolKey: pool },
    seen: []
  })
  const loaded = await createRuntimeRepository(storage).load()
  assert.equal(loaded.sessions.legacy, 'chat-legacy')
  assert.equal(loaded.sessionPools.poolKey.length, STORAGE_LIMITS.maxTopicSessionsPerPool)
  assert.equal(loaded.sessionPools.poolKey.at(-1).chat, 'chat-9')
  assert.equal(loaded.sessionPools.poolKey.at(-1).messageIds.length, STORAGE_LIMITS.maxTopicMessageIds)
  assert.equal(loaded.sessionPools.poolKey.at(-1).messageIds.at(-1), 'm-9-29')
  assert.deepEqual(loaded.sessionPools.poolKey.at(-1).issueKeys, ['DHRVI-2009'])
})

test('persists manualTrigger across reload and rejects invalid manualTrigger values', async () => {
  const storage = memoryStorage()
  await createRuntimeRepository(storage).save({
    jobs: [makeJob('manual1', { status: 'review', manualTrigger: true })],
    sessions: {},
    seen: []
  })
  const loaded = await createRuntimeRepository(storage).load()
  assert.equal(loaded.jobs.length, 1)
  assert.equal(loaded.jobs[0].manualTrigger, true)
  await storage.set('job.badmanual', {
    ...makeJob('badmanual'),
    manualTrigger: 'yes'
  })
  const invalid = await createRuntimeRepository(storage).load()
  assert.equal(invalid.jobs.some(job => job.id === 'badmanual'), false)
})

test('persists skipped jobs with skipReason and rejects invalid skipReason', async () => {
  const storage = memoryStorage()
  await createRuntimeRepository(storage).save({
    jobs: [makeJob('skipped1', { status: 'skipped', skipReason: '开发启动通知' })],
    sessions: {},
    seen: []
  })
  const loaded = await createRuntimeRepository(storage).load()
  assert.equal(loaded.jobs.length, 1)
  assert.equal(loaded.jobs[0].status, 'skipped')
  assert.equal(loaded.jobs[0].skipReason, '开发启动通知')
  await storage.set('job.badskip', {
    ...makeJob('badskip'),
    status: 'skipped',
    skipReason: 42
  })
  const invalid = await createRuntimeRepository(storage).load()
  assert.equal(invalid.jobs.some(job => job.id === 'badskip'), false)
})

test('persists internalNotes and fix workflow fields, truncates long fields, and rejects invalid fixStatus', async () => {
  const storage = memoryStorage()
  await createRuntimeRepository(storage).save({
    jobs: [makeJob('fix1', {
      status: 'sent',
      internalNotes: '内部排查'.repeat(2000),
      fixStatus: 'ready',
      fixSessionChat: 'fix-chat-1',
      fixRequestId: 'fix-req-1',
      fixAnswer: '已修复并部署测试环境，麻烦复测下。',
      fixInternal: '修改文件：src/a.ts',
      fixReplyMessageId: 'fix-msg-1',
      fixStartedAt: '2026-12-25T02:00:00.000Z'
    })],
    sessions: {},
    seen: []
  })
  const loaded = await createRuntimeRepository(storage).load()
  assert.equal(loaded.jobs.length, 1)
  const job = loaded.jobs[0]
  assert.equal(job.fixStatus, 'ready')
  assert.equal(job.fixSessionChat, 'fix-chat-1')
  assert.equal(job.fixRequestId, 'fix-req-1')
  assert.equal(job.fixAnswer, '已修复并部署测试环境，麻烦复测下。')
  assert.equal(job.fixInternal, '修改文件：src/a.ts')
  assert.equal(job.fixReplyMessageId, 'fix-msg-1')
  assert.equal(job.fixStartedAt, '2026-12-25T02:00:00.000Z')
  assert.equal(job.historyTrimmed, true)
  assert.ok(jsonBytes(job.internalNotes) <= STORAGE_LIMITS.historyFieldJsonBytes + 20)

  await storage.set('job.badfix', {
    ...makeJob('badfix'),
    status: 'sent',
    fixStatus: 'bogus-status'
  })
  const invalid = await createRuntimeRepository(storage).load()
  assert.equal(invalid.jobs.some(item => item.id === 'badfix'), false)
})

test('persists syncedNotes and correction fields, truncates long values, and rejects invalid correctionStatus', async () => {
  const storage = memoryStorage()
  await createRuntimeRepository(storage).save({
    jobs: [makeJob('corr1', {
      status: 'sent',
      syncedNotes: '最新结论'.repeat(2000),
      syncedAt: '2026-12-25T05:00:00.000Z',
      correctionStatus: 'sent',
      correctionAnswer: '更正：实际已修复并部署，请复测。',
      correctionReplyMessageId: 'corr-msg-1',
      correctionSeq: 1
    })],
    sessions: {},
    seen: []
  })
  const loaded = await createRuntimeRepository(storage).load()
  assert.equal(loaded.jobs.length, 1)
  const job = loaded.jobs[0]
  assert.equal(job.correctionStatus, 'sent')
  assert.equal(job.correctionAnswer, '更正：实际已修复并部署，请复测。')
  assert.equal(job.correctionReplyMessageId, 'corr-msg-1')
  assert.equal(job.correctionSeq, 1)
  assert.equal(job.syncedAt, '2026-12-25T05:00:00.000Z')
  assert.equal(job.historyTrimmed, true)
  assert.ok(jsonBytes(job.syncedNotes) <= STORAGE_LIMITS.historyFieldJsonBytes + 20)

  await storage.set('job.badcorr', {
    ...makeJob('badcorr'),
    status: 'sent',
    correctionStatus: 'bad-status'
  })
  const invalid = await createRuntimeRepository(storage).load()
  assert.equal(invalid.jobs.some(item => item.id === 'badcorr'), false)
})
