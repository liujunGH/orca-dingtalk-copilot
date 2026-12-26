import { createHash } from 'node:crypto'

export const STORAGE_LIMITS = {
  maxJobs: 120,
  maxUnfinished: 20,
  maxSeen: 5000,
  seenChunkSize: 500,
  maxSessions: 200,
  maxTopicSessions: 200,
  maxTopicSessionsPerPool: 8,
  maxTopicMessageIds: 12,
  maxTopicIssueKeys: 12,
  maxSessionPoolBytes: 80000,
  historyFieldJsonBytes: 6000,
  valueBudgetBytes: 200000
}

const STATE_KEY = 'state.v2'
const LEGACY_RUNTIME_KEY = 'runtime'
const JOB_PREFIX = 'job.'
const SEEN_PREFIX = 'seen.'
const TERMINAL_STATUSES = new Set(['sent', 'rejected', 'simulated', 'cancelled', 'executed', 'skipped'])
const STORED_JOB_ID = /^[A-Za-z0-9_-]{1,128}$/

export function jsonBytes(value) {
  return Buffer.byteLength(JSON.stringify(value), 'utf8')
}

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

function hashSerialized(value) {
  return createHash('sha256').update(value).digest('hex')
}

function hashJson(value) {
  return hashSerialized(JSON.stringify(value))
}

function isTerminal(job) {
  return TERMINAL_STATUSES.has(job.status)
}

export function truncateJsonBytes(text, maxBytes) {
  if (typeof text !== 'string' || !text) return ''
  if (jsonBytes(text) <= maxBytes) return text
  const ellipsis = '…'
  const ellipsisBytes = jsonBytes(ellipsis) - 2
  const budget = Math.max(0, maxBytes - 2 - ellipsisBytes)
  let output = ''
  let used = 0
  for (const character of text) {
    const bytes = jsonBytes(character) - 2
    if (used + bytes > budget) break
    output += character
    used += bytes
  }
  return output + ellipsis
}

export function archiveJob(job) {
  if (!isTerminal(job)) return job
  const question = truncateJsonBytes(job.question ?? '', STORAGE_LIMITS.historyFieldJsonBytes)
  const answer = truncateJsonBytes(job.answer ?? '', STORAGE_LIMITS.historyFieldJsonBytes)
  const internalNotes = typeof job.internalNotes === 'string'
    ? truncateJsonBytes(job.internalNotes, STORAGE_LIMITS.historyFieldJsonBytes)
    : undefined
  const fixAnswer = typeof job.fixAnswer === 'string'
    ? truncateJsonBytes(job.fixAnswer, STORAGE_LIMITS.historyFieldJsonBytes)
    : undefined
  const fixInternal = typeof job.fixInternal === 'string'
    ? truncateJsonBytes(job.fixInternal, STORAGE_LIMITS.historyFieldJsonBytes)
    : undefined
  const syncedNotes = typeof job.syncedNotes === 'string'
    ? truncateJsonBytes(job.syncedNotes, STORAGE_LIMITS.historyFieldJsonBytes)
    : undefined
  const correctionAnswer = typeof job.correctionAnswer === 'string'
    ? truncateJsonBytes(job.correctionAnswer, STORAGE_LIMITS.historyFieldJsonBytes)
    : undefined
  if (question !== job.question || answer !== job.answer ||
      internalNotes !== job.internalNotes || fixAnswer !== job.fixAnswer || fixInternal !== job.fixInternal ||
      syncedNotes !== job.syncedNotes || correctionAnswer !== job.correctionAnswer) {
    job.question = question
    job.answer = answer
    if (internalNotes !== undefined) job.internalNotes = internalNotes
    if (fixAnswer !== undefined) job.fixAnswer = fixAnswer
    if (fixInternal !== undefined) job.fixInternal = fixInternal
    if (syncedNotes !== undefined) job.syncedNotes = syncedNotes
    if (correctionAnswer !== undefined) job.correctionAnswer = correctionAnswer
    job.historyTrimmed = true
  }
  return job
}

export function pruneJobs(jobs) {
  const active = jobs.filter(job => !isTerminal(job))
  const activeSet = new Set(active)
  const terminalBudget = Math.max(0, STORAGE_LIMITS.maxJobs - active.length)
  let terminals = 0
  const kept = []
  for (const job of jobs) {
    if (activeSet.has(job)) {
      kept.push(job)
    } else if (terminals < terminalBudget) {
      kept.push(job)
      terminals += 1
    }
  }
  return kept
}

export function rememberSeen(seen, id) {
  if (!seen.includes(id)) seen.push(id)
  if (seen.length > STORAGE_LIMITS.maxSeen) seen.splice(0, seen.length - STORAGE_LIMITS.maxSeen)
}

export function rememberSession(sessions, key, value) {
  delete sessions[key]
  sessions[key] = value
  const keys = Object.keys(sessions)
  if (keys.length > STORAGE_LIMITS.maxSessions) {
    for (const stale of keys.slice(0, keys.length - STORAGE_LIMITS.maxSessions)) delete sessions[stale]
  }
}

function cleanSessions(input) {
  const sessions = {}
  if (!isObject(input)) return sessions
  for (const [key, value] of Object.entries(input)) {
    if (typeof key === 'string' && key && typeof value === 'string' && value) {
      rememberSession(sessions, key, value)
    }
  }
  return sessions
}

function cleanTopicSession(input) {
  if (!isObject(input)) return null
  const chat = typeof input.chat === 'string' ? input.chat.trim().slice(0, 256) : ''
  if (!chat) return null
  const text = (value, limit) => typeof value === 'string' && value ? value.slice(0, limit) : ''
  const list = (value, limit) => isStringArray(value)
    ? [...new Set(value.map(item => item.trim()).filter(Boolean))].slice(-limit)
    : []
  const issueKeys = Array.isArray(input.issueKeys)
    ? [...new Set(input.issueKeys.filter(item => typeof item === 'string' && item.trim()).map(item => item.trim().toUpperCase()))].slice(0, STORAGE_LIMITS.maxTopicIssueKeys)
    : []
  const updatedAt = typeof input.updatedAt === 'string' && Number.isFinite(Date.parse(input.updatedAt))
    ? input.updatedAt
    : '1970-01-01T00:00:00.000Z'
  const session = {
    chat,
    updatedAt,
    ...(text(input.title, 200) ? { title: text(input.title, 200) } : {}),
    ...(text(input.question, 400) ? { question: text(input.question, 400) } : {}),
    ...(text(input.lastReply, 400) ? { lastReply: text(input.lastReply, 400) } : {}),
    ...(issueKeys.length ? { issueKeys } : {}),
    ...(list(input.messageIds, STORAGE_LIMITS.maxTopicMessageIds).length ? { messageIds: list(input.messageIds, STORAGE_LIMITS.maxTopicMessageIds) } : {}),
    ...(list(input.replyMessageIds, STORAGE_LIMITS.maxTopicMessageIds).length ? { replyMessageIds: list(input.replyMessageIds, STORAGE_LIMITS.maxTopicMessageIds) } : {})
  }
  return session
}

export function cleanSessionPools(input) {
  const pools = {}
  if (!isObject(input)) return pools
  const collected = []
  for (const [key, value] of Object.entries(input)) {
    if (typeof key !== 'string' || !key || !Array.isArray(value)) continue
    const sessions = []
    for (const item of value) {
      const session = cleanTopicSession(item)
      if (!session) continue
      const existing = sessions.findIndex(entry => entry.chat === session.chat)
      if (existing >= 0) sessions.splice(existing, 1)
      sessions.push(session)
    }
    sessions.sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt))
    const kept = sessions.slice(-STORAGE_LIMITS.maxTopicSessionsPerPool)
    if (!kept.length) continue
    pools[key] = kept
    for (const session of kept) collected.push({ key, updatedAt: Date.parse(session.updatedAt) || 0 })
  }
  if (collected.length > STORAGE_LIMITS.maxTopicSessions) {
    collected.sort((a, b) => a.updatedAt - b.updatedAt)
    const remove = collected.slice(0, collected.length - STORAGE_LIMITS.maxTopicSessions)
    for (const item of remove) {
      const list = pools[item.key]
      if (!list) continue
      const index = list.findIndex(session => (Date.parse(session.updatedAt) || 0) === item.updatedAt)
      if (index >= 0) list.splice(index, 1)
      if (!list.length) delete pools[item.key]
    }
  }
  while (jsonBytes(pools) > STORAGE_LIMITS.maxSessionPoolBytes) {
    let oldestKey = ''
    let oldestAt = Infinity
    for (const [key, sessions] of Object.entries(pools)) {
      for (const session of sessions) {
        const at = Date.parse(session.updatedAt) || 0
        if (at < oldestAt) {
          oldestAt = at
          oldestKey = key
        }
      }
    }
    if (!oldestKey) break
    const list = pools[oldestKey]
    list.sort((a, b) => (Date.parse(a.updatedAt) || 0) - (Date.parse(b.updatedAt) || 0))
    list.shift()
    if (!list.length) delete pools[oldestKey]
  }
  return pools
}

function isStringArray(value) {
  return Array.isArray(value) && value.every(item => typeof item === 'string')
}

function isMediaRefArray(value) {
  return Array.isArray(value) && value.every(item => isObject(item) &&
    typeof item.mediaId === 'string' && typeof item.messageId === 'string' &&
    typeof item.conversationId === 'string' &&
    (item.label === undefined || typeof item.label === 'string'))
}

function optionalStringArray(job, field) {
  return job[field] === undefined || isStringArray(job[field])
}

function validStoredJob(job, expectedId) {
  return isObject(job) && job.id === expectedId &&
    typeof job.ruleId === 'string' && typeof job.ruleName === 'string' &&
    typeof job.bot === 'string' &&
    typeof job.profile === 'string' && typeof job.conversation === 'string' &&
    typeof job.sender === 'string' && typeof job.message === 'string' &&
    typeof job.question === 'string' && typeof job.answer === 'string' &&
    typeof job.status === 'string' && typeof job.createdAt === 'string' &&
    (job.historyTrimmed === undefined || typeof job.historyTrimmed === 'boolean') &&
    (job.simulated === undefined || typeof job.simulated === 'boolean') &&
    (job.senderName === undefined || typeof job.senderName === 'string') &&
    (job.conversationName === undefined || typeof job.conversationName === 'string') &&
    (job.error === undefined || typeof job.error === 'string') &&
    (job.errorStage === undefined || typeof job.errorStage === 'string') &&
    (job.sessionChat === undefined || typeof job.sessionChat === 'string') &&
    (job.requestId === undefined || typeof job.requestId === 'string') &&
    (job.reviewNote === undefined || typeof job.reviewNote === 'string') &&
    (job.skipReason === undefined || typeof job.skipReason === 'string') &&
    (job.manualInterjection === undefined || typeof job.manualInterjection === 'boolean') &&
    (job.manualTrigger === undefined || typeof job.manualTrigger === 'boolean') &&
    optionalStringArray(job, 'sourceMessageIds') &&
    optionalStringArray(job, 'issueKeys') &&
    (job.quotedMessageId === undefined || typeof job.quotedMessageId === 'string') &&
    (job.quotedText === undefined || typeof job.quotedText === 'string') &&
    (job.quotedSender === undefined || typeof job.quotedSender === 'string') &&
    (job.replyMessageId === undefined || typeof job.replyMessageId === 'string') &&
    optionalStringArray(job, 'mediaFiles') &&
    optionalStringArray(job, 'mediaErrors') &&
    (job.mediaRefs === undefined || isMediaRefArray(job.mediaRefs)) &&
    (job.auto === undefined || typeof job.auto === 'boolean') &&
    (job.execOnly === undefined || typeof job.execOnly === 'boolean') &&
    (job.autoHeld === undefined || ['cooldown', 'daily-limit'].includes(job.autoHeld)) &&
    (job.internalNotes === undefined || typeof job.internalNotes === 'string') &&
    (job.syncedNotes === undefined || typeof job.syncedNotes === 'string') &&
    (job.syncedAt === undefined || typeof job.syncedAt === 'string') &&
    (job.correctionStatus === undefined || ['draft', 'sent', 'failed'].includes(job.correctionStatus)) &&
    (job.correctionAnswer === undefined || typeof job.correctionAnswer === 'string') &&
    (job.correctionNote === undefined || typeof job.correctionNote === 'string') &&
    (job.correctionError === undefined || typeof job.correctionError === 'string') &&
    (job.correctionReplyMessageId === undefined || typeof job.correctionReplyMessageId === 'string') &&
    (job.correctionSeq === undefined || (Number.isInteger(job.correctionSeq) && job.correctionSeq >= 0)) &&
    (job.fixStatus === undefined || ['none', 'dismissed', 'working', 'ready', 'sent', 'failed'].includes(job.fixStatus)) &&
    (job.fixSessionChat === undefined || typeof job.fixSessionChat === 'string') &&
    (job.fixRequestId === undefined || typeof job.fixRequestId === 'string') &&
    (job.fixAnswer === undefined || typeof job.fixAnswer === 'string') &&
    (job.fixInternal === undefined || typeof job.fixInternal === 'string') &&
    (job.fixError === undefined || typeof job.fixError === 'string') &&
    (job.fixReplyMessageId === undefined || typeof job.fixReplyMessageId === 'string') &&
    (job.fixStartedAt === undefined || typeof job.fixStartedAt === 'string')
}

function normalizeLegacyJob(job) {
  if (!isObject(job) || typeof job.id !== 'string' || !STORED_JOB_ID.test(job.id)) return null
  const text = (value, fallback = '') => typeof value === 'string' ? value : fallback
  return archiveJob({
    id: job.id,
    ruleId: text(job.ruleId),
    ruleName: text(job.ruleName),
    bot: text(job.bot),
    profile: text(job.profile),
    conversation: text(job.conversation),
    sender: text(job.sender),
    message: text(job.message),
    question: text(job.question),
    answer: text(job.answer),
    status: text(job.status, 'unknown') || 'unknown',
    createdAt: text(job.createdAt, '1970-01-01T00:00:00.000Z') || '1970-01-01T00:00:00.000Z',
    ...(job.historyTrimmed === true ? { historyTrimmed: true } : {}),
    ...(job.simulated === true ? { simulated: true } : {}),
    ...(typeof job.senderName === 'string' && job.senderName ? { senderName: job.senderName } : {}),
    ...(typeof job.conversationName === 'string' && job.conversationName ? { conversationName: job.conversationName } : {}),
    ...(typeof job.error === 'string' && job.error ? { error: job.error } : {}),
    ...(typeof job.errorStage === 'string' && job.errorStage ? { errorStage: job.errorStage } : {}),
    ...(job.auto === true ? { auto: true } : {}),
    ...(job.execOnly === true ? { execOnly: true } : {}),
    ...(['cooldown', 'daily-limit'].includes(job.autoHeld) ? { autoHeld: job.autoHeld } : {}),
    ...(typeof job.sessionChat === 'string' && job.sessionChat ? { sessionChat: job.sessionChat } : {}),
    ...(typeof job.requestId === 'string' && job.requestId ? { requestId: job.requestId } : {}),
    ...(typeof job.reviewNote === 'string' && job.reviewNote ? { reviewNote: job.reviewNote } : {}),
    ...(typeof job.skipReason === 'string' && job.skipReason ? { skipReason: job.skipReason } : {}),
    ...(job.manualInterjection === true ? { manualInterjection: true } : {}),
    ...(job.manualTrigger === true ? { manualTrigger: true } : {}),
    ...(isStringArray(job.sourceMessageIds) ? { sourceMessageIds: job.sourceMessageIds.filter(value => typeof value === 'string') } : {}),
    ...(isStringArray(job.issueKeys) ? { issueKeys: job.issueKeys.filter(value => typeof value === 'string') } : {}),
    ...(typeof job.quotedMessageId === 'string' && job.quotedMessageId ? { quotedMessageId: job.quotedMessageId } : {}),
    ...(typeof job.quotedText === 'string' && job.quotedText ? { quotedText: job.quotedText } : {}),
    ...(typeof job.quotedSender === 'string' && job.quotedSender ? { quotedSender: job.quotedSender } : {}),
    ...(typeof job.replyMessageId === 'string' && job.replyMessageId ? { replyMessageId: job.replyMessageId } : {}),
    ...(isStringArray(job.mediaFiles) ? { mediaFiles: job.mediaFiles } : {}),
    ...(isStringArray(job.mediaErrors) ? { mediaErrors: job.mediaErrors } : {}),
    ...(isMediaRefArray(job.mediaRefs) ? { mediaRefs: job.mediaRefs } : {}),
    ...(typeof job.internalNotes === 'string' && job.internalNotes ? { internalNotes: job.internalNotes } : {}),
    ...(typeof job.syncedNotes === 'string' && job.syncedNotes ? { syncedNotes: job.syncedNotes } : {}),
    ...(typeof job.syncedAt === 'string' && job.syncedAt ? { syncedAt: job.syncedAt } : {}),
    ...(['draft', 'sent', 'failed'].includes(job.correctionStatus) ? { correctionStatus: job.correctionStatus } : {}),
    ...(typeof job.correctionAnswer === 'string' && job.correctionAnswer ? { correctionAnswer: job.correctionAnswer } : {}),
    ...(typeof job.correctionNote === 'string' && job.correctionNote ? { correctionNote: job.correctionNote } : {}),
    ...(typeof job.correctionError === 'string' && job.correctionError ? { correctionError: job.correctionError } : {}),
    ...(typeof job.correctionReplyMessageId === 'string' && job.correctionReplyMessageId ? { correctionReplyMessageId: job.correctionReplyMessageId } : {}),
    ...(Number.isInteger(job.correctionSeq) && job.correctionSeq >= 0 ? { correctionSeq: job.correctionSeq } : {}),
    ...(['none', 'dismissed', 'working', 'ready', 'sent', 'failed'].includes(job.fixStatus) ? { fixStatus: job.fixStatus } : {}),
    ...(typeof job.fixSessionChat === 'string' && job.fixSessionChat ? { fixSessionChat: job.fixSessionChat } : {}),
    ...(typeof job.fixRequestId === 'string' && job.fixRequestId ? { fixRequestId: job.fixRequestId } : {}),
    ...(typeof job.fixAnswer === 'string' && job.fixAnswer ? { fixAnswer: job.fixAnswer } : {}),
    ...(typeof job.fixInternal === 'string' && job.fixInternal ? { fixInternal: job.fixInternal } : {}),
    ...(typeof job.fixError === 'string' && job.fixError ? { fixError: job.fixError } : {}),
    ...(typeof job.fixReplyMessageId === 'string' && job.fixReplyMessageId ? { fixReplyMessageId: job.fixReplyMessageId } : {}),
    ...(typeof job.fixStartedAt === 'string' && job.fixStartedAt ? { fixStartedAt: job.fixStartedAt } : {})
  })
}

function jobStorageKey(id) {
  return `${JOB_PREFIX}${id}`
}

function seenStorageKey(index) {
  return `${SEEN_PREFIX}${index}`
}

export function createRuntimeRepository(storage) {
  const writtenJobs = new Map()
  const writtenSeen = new Map()
  let writtenStateHash = null
  let previousIds = new Set()
  let previousSeenChunks = 0
  let legacyPresent = false
  let chain = Promise.resolve()

  async function cleanupOrphans(ids, chunks) {
    if (typeof storage.keys !== 'function' || typeof storage.delete !== 'function') return
    const keepJobs = new Set(ids.map(jobStorageKey))
    const keepSeen = new Set(Array.from({ length: chunks }, (_, index) => seenStorageKey(index)))
    let keys
    try {
      keys = await storage.keys()
    } catch {
      return
    }
    for (const key of keys) {
      if ((key.startsWith(JOB_PREFIX) && !keepJobs.has(key)) ||
          (key.startsWith(SEEN_PREFIX) && !keepSeen.has(key))) {
        try {
          await storage.delete(key)
        } catch {}
      }
    }
  }

  async function load() {
    const state = await storage.get(STATE_KEY)
    if (isObject(state) && state.v === 2) {
      const ids = Array.isArray(state.jobIds)
        ? [...new Set(state.jobIds.filter(id => typeof id === 'string' && STORED_JOB_ID.test(id)))].slice(0, STORAGE_LIMITS.maxJobs)
        : []
      const loadedJobs = await Promise.all(ids.map(id => storage.get(jobStorageKey(id))))
      const jobs = []
      const jobIds = []
      for (let index = 0; index < ids.length; index += 1) {
        const job = loadedJobs[index]
        if (!validStoredJob(job, ids[index])) continue
        jobs.push(job)
        jobIds.push(job.id)
        writtenJobs.set(job.id, hashJson(job))
      }
      const maxChunks = Math.ceil(STORAGE_LIMITS.maxSeen / STORAGE_LIMITS.seenChunkSize)
      const chunkCount = Number.isInteger(state.seenChunks)
        ? Math.max(0, Math.min(maxChunks, state.seenChunks))
        : 0
      const seen = []
      for (let index = 0; index < chunkCount; index += 1) {
        const chunk = await storage.get(seenStorageKey(index))
        if (!Array.isArray(chunk)) continue
        const values = chunk.filter(value => typeof value === 'string' && value)
        for (const value of values) seen.push(value)
        writtenSeen.set(index, hashJson(values))
      }
      const limitedSeen = seen.length > STORAGE_LIMITS.maxSeen
        ? seen.slice(seen.length - STORAGE_LIMITS.maxSeen)
        : seen
      const sessions = cleanSessions(state.sessions)
      const sessionPools = cleanSessionPools(state.sessionPools)
      const limitedJobs = pruneJobs(jobs)
      previousIds = new Set(jobIds)
      previousSeenChunks = chunkCount
      writtenStateHash = hashJson({
        v: 2,
        jobIds,
        seenChunks: chunkCount,
        seenCount: limitedSeen.length,
        sessions,
        sessionPools
      })
      await cleanupOrphans(jobIds, chunkCount)
      return { jobs: limitedJobs, sessions, sessionPools, seen: limitedSeen, migrated: false }
    }

    const legacy = await storage.get(LEGACY_RUNTIME_KEY)
    if (isObject(legacy) && Array.isArray(legacy.jobs)) {
      legacyPresent = true
      const deduplicated = new Map()
      for (const input of legacy.jobs) {
        const job = normalizeLegacyJob(input)
        if (job && !deduplicated.has(job.id)) deduplicated.set(job.id, job)
      }
      const jobs = [...deduplicated.values()]
      const seen = Array.isArray(legacy.seen)
        ? legacy.seen.filter(value => typeof value === 'string' && value).slice(-STORAGE_LIMITS.maxSeen)
        : []
      return {
        jobs: pruneJobs(jobs),
        sessions: cleanSessions(legacy.sessions),
        sessionPools: cleanSessionPools(legacy.sessionPools),
        seen,
        migrated: true
      }
    }

    return { jobs: [], sessions: {}, sessionPools: {}, seen: [], migrated: false }
  }

  async function write(snapshot) {
    const jobIds = snapshot.jobs.map(job => job.id)
    const jobWrites = []
    const nextJobHashes = new Map()
    for (const original of snapshot.jobs) {
      const stored = archiveJob(clone(original))
      if (jsonBytes(stored) > STORAGE_LIMITS.valueBudgetBytes) {
        throw new Error('单条任务数据超过插件存储预算')
      }
      const serialized = JSON.stringify(stored)
      const hash = hashSerialized(serialized)
      nextJobHashes.set(stored.id, hash)
      if (writtenJobs.get(stored.id) !== hash) jobWrites.push([jobStorageKey(stored.id), stored])
    }

    const chunks = []
    for (let index = 0; index < snapshot.seen.length; index += STORAGE_LIMITS.seenChunkSize) {
      chunks.push(snapshot.seen.slice(index, index + STORAGE_LIMITS.seenChunkSize))
    }
    const seenWrites = []
    const nextSeenHashes = new Map()
    for (let index = 0; index < chunks.length; index += 1) {
      const chunk = chunks[index]
      if (jsonBytes(chunk) > STORAGE_LIMITS.valueBudgetBytes) {
        throw new Error('去重记录超过插件存储预算')
      }
      const hash = hashJson(chunk)
      nextSeenHashes.set(index, hash)
      if (writtenSeen.get(index) !== hash) seenWrites.push([seenStorageKey(index), chunk])
    }

    const state = {
      v: 2,
      jobIds,
      seenChunks: chunks.length,
      seenCount: snapshot.seen.length,
      sessions: snapshot.sessions,
      sessionPools: snapshot.sessionPools || {}
    }
    if (jsonBytes(state) > STORAGE_LIMITS.valueBudgetBytes) {
      throw new Error('插件索引超过存储预算')
    }
    const stateSerialized = JSON.stringify(state)
    const stateHash = hashSerialized(stateSerialized)
    const writeState = writtenStateHash !== stateHash || legacyPresent

    try {
      for (const [key, value] of jobWrites) await storage.set(key, value)
      for (const [key, value] of seenWrites) await storage.set(key, value)
      if (writeState) await storage.set(STATE_KEY, state)

      for (const id of previousIds) {
        if (!jobIds.includes(id)) await storage.delete(jobStorageKey(id))
      }
      for (let index = chunks.length; index < previousSeenChunks; index += 1) {
        await storage.delete(seenStorageKey(index))
      }
      if (legacyPresent) {
        await storage.delete(LEGACY_RUNTIME_KEY)
        legacyPresent = false
      }
    } catch (error) {
      writtenJobs.clear()
      writtenSeen.clear()
      writtenStateHash = null
      throw error
    }

    writtenJobs.clear()
    for (const [id, hash] of nextJobHashes) writtenJobs.set(id, hash)
    writtenSeen.clear()
    for (const [index, hash] of nextSeenHashes) writtenSeen.set(index, hash)
    writtenStateHash = stateHash
    previousIds = new Set(jobIds)
    previousSeenChunks = chunks.length
  }

  function save(runtime) {
    const snapshot = {
      jobs: clone(runtime.jobs),
      sessions: clone(runtime.sessions),
      sessionPools: cleanSessionPools(runtime.sessionPools || {}),
      seen: runtime.seen.slice(-STORAGE_LIMITS.maxSeen)
    }
    const run = chain.catch(() => {}).then(() => write(snapshot))
    chain = run.catch(() => {})
    return run
  }

  return { load, save }
}
