import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { accessSync, constants, existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'

export const AI_REPLY_PREFIX = '【AI助手回复，非本人】'
export const MAX_MESSAGE_CHARS = 16000
export const MAX_REPLY_PROMPT_CHARS = 1000
export const MAX_CONFIG_BYTES = 200000
export const MAX_RULES = 20
export const MAX_TARGETS = 20
export const MAX_ALLOWED_SENDERS = 100
export const MAX_LISTENER_SCOPES = 20
export const MAX_LABELS = 1000
export const MAX_DISCOVERY_OPTIONS = 500
export const MAX_PREFIXES = 20
export const RULE_KINDS = ['group', 'all-group', 'sender', 'all-direct', 'at-me']
export const SESSION_MODES = ['continuous', 'single']
export const AUTO_COOLDOWN_MAX_SECONDS = 86400
export const AUTO_DAILY_LIMIT_MAX = 10000
export const RECONNECT_DELAYS_MS = [3000, 10000, 30000, 60000]
export const MAX_RECONNECT_FAILURES = 5
export const AUTH_EXPIRY_WARNING_DAYS = 3

export const REJECTION_REASON_LABELS = {
  'ai-tag': 'AI 回复标记（防循环）',
  whitelist: '不在发送人白名单',
  prefix: '未匹配触发前缀',
  scope: '会话或发送人不在监听范围',
  type: '事件类型不匹配',
  invalid: '事件字段不完整',
  disabled: '规则已停用',
  duplicate: '重复消息，已去重',
  'unknown-session': '该会话有待确认任务',
  'queue-full': '待处理任务已满',
  cooldown: '自动回复冷却中，已转为待审核',
  'daily-limit': '已达每日自动发送上限，已转为待审核'
}

export function reconnectDelayMs(failures) {
  const index = Math.max(0, Math.min(RECONNECT_DELAYS_MS.length - 1, Number(failures || 1) - 1))
  return RECONNECT_DELAYS_MS[index]
}

export function parsePrefixes(value) {
  if (typeof value !== 'string') return []
  const seen = new Set()
  const output = []
  for (const part of value.split(/[,，、;；]+/)) {
    const trigger = part.trim()
    if (!trigger) continue
    const key = trigger.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    output.push(trigger)
  }
  return output
}

export const defaults = {
  profile: '', dwsPath: 'dws', orcaPath: 'orca', timeoutSeconds: 600, rules: [],
  notifyReview: true, notifyAlerts: true, autoStart: false,
  autoCooldownSeconds: 0, autoDailyLimit: 0
}

export function parseIdList(value, maxItems = MAX_TARGETS) {
  const values = Array.isArray(value)
    ? value
    : (typeof value === 'string' ? value.split(/[,，、\r\n]+/) : [])
  const seen = new Set()
  const output = []
  for (const valueItem of values) {
    if (typeof valueItem !== 'string') continue
    const id = valueItem.trim()
    if (!id) continue
    if (id.length > 512 || /[\0\r\n\s]/.test(id)) throw new Error('目标 ID 格式错误')
    if (seen.has(id)) continue
    seen.add(id)
    output.push(id)
    if (output.length > maxItems) throw new Error(`目标数量不能超过 ${maxItems} 个`)
  }
  return output
}

function ruleTargets(rule) {
  if (Array.isArray(rule?.targets)) return rule.targets.filter(value => typeof value === 'string')
  if (typeof rule?.target === 'string') return parseIdList(rule.target, MAX_TARGETS)
  return []
}

function ruleAllowedSenders(rule) {
  if (Array.isArray(rule?.allowedSenders)) return parseIdList(rule.allowedSenders, MAX_ALLOWED_SENDERS)
  if (typeof rule?.allowedSenders === 'string') return parseIdList(rule.allowedSenders, MAX_ALLOWED_SENDERS)
  return []
}

export function migrateLegacyConfig(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return defaults
  const rules = Array.isArray(input.rules)
    ? input.rules.map(rule => {
      if (!rule || typeof rule !== 'object' || Array.isArray(rule)) return rule
      const targets = ruleTargets(rule)
      let kind = rule.kind
      if (rule.enabled === true && kind === 'group' && !targets.length) kind = 'all-group'
      if (rule.enabled === true && kind === 'sender' && !targets.length) kind = 'all-direct'
      return {
        ...rule,
        kind,
        sessionMode: rule.sessionMode ?? 'continuous',
        replyPrompt: typeof rule.replyPrompt === 'string' ? rule.replyPrompt : ''
      }
    })
    : []
  return { ...input, rules }
}

function normalizedRule(rule) {
  if (!rule || typeof rule !== 'object') throw new Error('规则格式错误')
  for (const field of ['id', 'name', 'bot', 'prefix']) {
    if (typeof rule[field] !== 'string' || rule[field].length > 256 || /[\0\r\n]/.test(rule[field])) {
      throw new Error(`规则字段错误：${field}`)
    }
  }
  const sessionMode = rule.sessionMode ?? 'continuous'
  const replyPrompt = rule.replyPrompt ?? ''
  if (typeof replyPrompt !== 'string' || replyPrompt.length > MAX_REPLY_PROMPT_CHARS || /\0/.test(replyPrompt)) {
    throw new Error(`回复要求不能超过 ${MAX_REPLY_PROMPT_CHARS} 字且不能含非法字符`)
  }
  if (typeof rule.enabled !== 'boolean' ||
      !RULE_KINDS.includes(rule.kind) ||
      !['review', 'auto'].includes(rule.mode) ||
      !SESSION_MODES.includes(sessionMode)) {
    throw new Error('规则类型错误')
  }
  const rawTargets = rule.targets !== undefined ? rule.targets : (rule.target ?? [])
  if (typeof rawTargets !== 'string' && !Array.isArray(rawTargets)) throw new Error('监听目标格式错误')
  const targets = ['all-group', 'all-direct'].includes(rule.kind)
    ? []
    : parseIdList(rawTargets, MAX_TARGETS)
  const allowedSenders = rule.kind === 'sender' ? [] : ruleAllowedSenders(rule)
  if (rule.enabled && (!rule.bot.trim() || !rule.name.trim())) throw new Error('启用规则需填写名称和 Bot')
  if (rule.enabled && rule.kind === 'group' && !targets.length) throw new Error('指定群聊规则请至少选择一个群')
  if (rule.enabled && rule.kind === 'sender' && !targets.length) throw new Error('指定发送人规则请至少选择一位联系人')
  const prefixes = parsePrefixes(rule.prefix)
  if (rule.enabled && rule.kind !== 'at-me' && !prefixes.length) throw new Error('该监听范围需填写触发前缀')
  if (rule.prefix.length > 256) throw new Error('触发前缀过长')
  if (prefixes.length > MAX_PREFIXES) throw new Error(`触发前缀不能超过 ${MAX_PREFIXES} 个`)
  if (rule.prefix.trim().startsWith(AI_REPLY_PREFIX) || prefixes.some(trigger => trigger.startsWith(AI_REPLY_PREFIX))) {
    throw new Error('触发前缀不能使用 AI 回复标记')
  }
  return {
    id: rule.id, name: rule.name, enabled: rule.enabled, kind: rule.kind,
    targets, bot: rule.bot, prefix: rule.prefix,
    allowedSenders: allowedSenders.join(','), mode: rule.mode,
    sessionMode, replyPrompt
  }
}

function normalizeLabels(input) {
  if (input === undefined || input === null) return {}
  if (typeof input !== 'object' || Array.isArray(input)) throw new Error('名称映射格式错误')
  const entries = Object.entries(input)
  if (entries.length > MAX_LABELS) throw new Error(`名称映射最多 ${MAX_LABELS} 项`)
  const labels = {}
  for (const [key, value] of entries) {
    if (typeof key !== 'string' || typeof value !== 'string' ||
        !key || key.length > 512 || value.length > 256 || /[\0\r\n]/.test(key) || /[\0\r\n]/.test(value)) {
      throw new Error('名称映射字段格式错误')
    }
    labels[key] = value
  }
  return labels
}

export function validateConfig(input) {
  if (!input || typeof input !== 'object') throw new Error('配置格式错误')
  const config = { ...defaults, ...input }
  for (const field of ['profile', 'dwsPath', 'orcaPath']) {
    if (config[field] === undefined) config[field] = ''
    if (typeof config[field] !== 'string' || /[\0\r\n]/.test(config[field])) throw new Error(`配置字段错误：${field}`)
  }
  for (const field of ['profile', 'dwsPath', 'orcaPath']) {
    if (config[field].length > 1024) throw new Error(`配置字段过长：${field}`)
  }
  if (!config.dwsPath || !config.orcaPath) throw new Error('请填写 CLI 路径')
  if (!Number.isInteger(config.timeoutSeconds) || config.timeoutSeconds < 30 || config.timeoutSeconds > 3600) throw new Error('超时需为 30–3600 秒')
  for (const field of ['notifyReview', 'notifyAlerts', 'autoStart']) {
    if (typeof config[field] !== 'boolean') throw new Error(`${field} 需为布尔值`)
  }
  if (!Number.isInteger(config.autoCooldownSeconds) || config.autoCooldownSeconds < 0 || config.autoCooldownSeconds > AUTO_COOLDOWN_MAX_SECONDS) {
    throw new Error(`自动回复冷却需为 0–${AUTO_COOLDOWN_MAX_SECONDS} 秒的整数`)
  }
  if (!Number.isInteger(config.autoDailyLimit) || config.autoDailyLimit < 0 || config.autoDailyLimit > AUTO_DAILY_LIMIT_MAX) {
    throw new Error(`每日自动发送上限需为 0–${AUTO_DAILY_LIMIT_MAX} 的整数`)
  }
  if (!Array.isArray(config.rules) || config.rules.length > MAX_RULES) throw new Error(`最多 ${MAX_RULES} 条规则`)
  const rules = config.rules.map(normalizedRule)
  const labels = normalizeLabels(config.labels)
  const ids = new Set()
  for (const rule of rules) {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(rule.id) || ids.has(rule.id)) throw new Error('规则 ID 重复或无效')
    ids.add(rule.id)
  }
  if (rules.some(rule => rule.enabled) && !/^[^:\s]+:[^:\s]+$/.test(config.profile)) {
    throw new Error('请选择固定钉钉账号')
  }
  const scopes = new Set()
  for (const rule of rules) for (const scope of scopesForRule(rule)) scopes.add(scope.key)
  if (scopes.size > MAX_LISTENER_SCOPES) {
    throw new Error(`同时最多监听 ${MAX_LISTENER_SCOPES} 个群或发送人范围，请减少目标或改用不限定范围的规则`)
  }
  const output = {
    profile: config.profile,
    dwsPath: config.dwsPath,
    orcaPath: config.orcaPath,
    timeoutSeconds: config.timeoutSeconds,
    notifyReview: config.notifyReview,
    notifyAlerts: config.notifyAlerts,
    autoStart: config.autoStart,
    autoCooldownSeconds: config.autoCooldownSeconds,
    autoDailyLimit: config.autoDailyLimit,
    rules,
    labels
  }
  if (Buffer.byteLength(JSON.stringify(output), 'utf8') > MAX_CONFIG_BYTES) throw new Error('配置过大，请缩短白名单或规则数量')
  return output
}

export function scopesForRule(rule) {
  if (!rule.enabled) return []
  const targets = ruleTargets(rule)
  if (rule.kind === 'group') {
    return targets.map(target => ({ key: `group:${target}`, listenKind: 'group', target }))
  }
  if (rule.kind === 'all-group') {
    return [{ key: 'all-group', listenKind: 'all-group', target: '' }]
  }
  if (rule.kind === 'sender') {
    return targets.map(target => ({ key: `sender:${target}`, listenKind: 'sender', target }))
  }
  if (rule.kind === 'all-direct') {
    return [{ key: 'all-direct', listenKind: 'all-direct', target: '' }]
  }
  return [{ key: 'at-me', listenKind: 'at-me', target: '' }]
}

export function ruleScopeKey(rule) {
  return scopesForRule(rule).map(scope => scope.key).join('|')
}

export function groupRulesByScope(rules) {
  const groups = new Map()
  for (const rule of rules) {
    if (!rule.enabled) continue
    for (const scope of scopesForRule(rule)) {
      const existing = groups.get(scope.key)
      if (existing) existing.ruleIds.push(rule.id)
      else groups.set(scope.key, { ...scope, rule, ruleIds: [rule.id] })
    }
  }
  return [...groups.values()]
}

export function listenerArgs(config, scope) {
  let listenKind = scope.listenKind
  let target = typeof scope.target === 'string' ? scope.target : ''
  if (!listenKind) {
    const targets = ruleTargets(scope)
    target = targets[0] ?? ''
    if (scope.kind === 'group') listenKind = 'group'
    else if (scope.kind === 'all-group') listenKind = 'all-group'
    else if (scope.kind === 'sender') listenKind = 'sender'
    else if (scope.kind === 'all-direct') listenKind = 'all-direct'
    else listenKind = 'at-me'
  }
  const args = ['--profile', config.profile, 'event', '+listen-im', '--kind', listenKind, '--events', 'message']
  if (listenKind === 'group' && target) args.push('--chat-id', target)
  if (listenKind === 'sender' && target) args.push('--open-dingtalk-id', target)
  return [...args, '--format', 'ndjson']
}

export function unwrapEvent(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  if (typeof input.data === 'string') {
    try {
      const inner = JSON.parse(input.data)
      if (inner && typeof inner === 'object' && !Array.isArray(inner)) return { ...input, ...inner }
    } catch {}
  }
  if (input.data && typeof input.data === 'object' && !Array.isArray(input.data)) return { ...input, ...input.data }
  return input
}

export function normalizeEvent(input) {
  const event = unwrapEvent(input)
  if (!event) return null
  const normalized = { ...event }
  for (const [snake, camel] of [
    ['message_id', 'messageId'],
    ['conversation_id', 'conversationId'],
    ['sender_open_dingtalk_id', 'senderOpenDingTalkId'],
    ['event_id', 'eventId'],
    ['event_time', 'eventTime'],
    ['create_time', 'createTime']
  ]) {
    if (typeof normalized[snake] !== 'string' && typeof normalized[camel] === 'string') {
      normalized[snake] = normalized[camel]
    }
  }
  if (typeof normalized.content !== 'string' && typeof normalized.text === 'string') {
    normalized.content = normalized.text
  }
  if (typeof normalized.type !== 'string' && typeof normalized.eventKey === 'string') {
    normalized.type = normalized.eventKey
  }
  if (normalized.messageAiSendFlag === undefined) {
    normalized.messageAiSendFlag = normalized.message_ai_send_flag ?? normalized.aiSendFlag ?? normalized.ai_send_flag
  }
  return normalized
}

function matchSinglePrefix(trimmed, trigger) {
  if (trimmed.slice(0, trigger.length).toLowerCase() !== trigger.toLowerCase()) return null
  const rest = trimmed.slice(trigger.length)
  if (!rest) return null
  if (/[A-Za-z0-9]$/.test(trigger) && /^[A-Za-z0-9]/.test(rest)) return null
  const question = rest.replace(/^[\s:：,，]+/, '').trim()
  return question && question.length <= MAX_MESSAGE_CHARS ? question : null
}

export function matchPrefix(content, prefix) {
  if (typeof content !== 'string') return null
  const trimmed = content.trimStart()
  if (!trimmed || trimmed.startsWith(AI_REPLY_PREFIX)) return null
  const triggers = parsePrefixes(prefix)
  if (!triggers.length) {
    const question = trimmed.trim()
    return question && question.length <= MAX_MESSAGE_CHARS ? question : null
  }
  const ordered = [...triggers].sort((a, b) => b.length - a.length)
  for (const trigger of ordered) {
    const matched = matchSinglePrefix(trimmed, trigger)
    if (matched) return matched
  }
  return null
}

function matchAtMePrefix(content, prefix) {
  if (typeof content !== 'string') return null
  const trimmed = content.trimStart()
  const triggers = parsePrefixes(prefix)
  if (!trimmed.startsWith('@') || !triggers.length) return null
  const lower = trimmed.toLowerCase()
  const ordered = [...triggers].sort((a, b) => b.length - a.length)
  for (const trigger of ordered) {
    const needle = trigger.toLowerCase()
    let index = lower.indexOf(needle, 1)
    while (index > 0) {
      const before = trimmed[index - 1]
      if (/\s/.test(before) || before === ':' || before === '：' || before === ',' || before === '，') {
        const accepted = matchSinglePrefix(trimmed.slice(index), trigger)
        if (accepted) return accepted
      }
      index = lower.indexOf(needle, index + trigger.length)
    }
  }
  return null
}

export function evaluateEvent(rule, event) {
  if (!rule?.enabled) return { accepted: null, reason: 'disabled' }
  event = normalizeEvent(event)
  if (!event) return { accepted: null, reason: 'invalid' }
  const types = {
    group: ['user_im_message_receive_group', 'user_im_message_receive_group_all'],
    'all-group': ['user_im_message_receive_group', 'user_im_message_receive_group_all'],
    sender: ['user_im_message_receive_user', 'user_im_message_receive_o2o', 'user_im_message_receive_o2o_all'],
    'all-direct': ['user_im_message_receive_o2o', 'user_im_message_receive_o2o_all'],
    'at-me': ['user_im_message_receive_at']
  }
  if (!types[rule.kind]?.includes(event.type)) return { accepted: null, reason: 'type' }
  for (const field of ['message_id', 'conversation_id', 'sender_open_dingtalk_id', 'content']) {
    if (typeof event[field] !== 'string' || !event[field].trim()) return { accepted: null, reason: 'invalid' }
  }
  const aiFlag = event.messageAiSendFlag
  if (aiFlag === true || ['dws', 'true', '1'].includes(String(aiFlag ?? '').toLowerCase())) {
    return { accepted: null, reason: 'ai-tag' }
  }
  const targets = ruleTargets(rule)
  if (rule.kind === 'group' && (!targets.length || !targets.includes(event.conversation_id))) {
    return { accepted: null, reason: 'scope' }
  }
  if (rule.kind === 'sender' && (!targets.length || !targets.includes(event.sender_open_dingtalk_id))) {
    return { accepted: null, reason: 'scope' }
  }
  if (rule.kind === 'at-me' && targets.length && !targets.includes(event.conversation_id)) {
    return { accepted: null, reason: 'scope' }
  }
  if (rule.kind !== 'sender') {
    const allow = ruleAllowedSenders(rule)
    if (allow.length && !allow.includes(event.sender_open_dingtalk_id)) {
      return { accepted: null, reason: 'whitelist' }
    }
  }
  const accepted = matchPrefix(event.content, rule.prefix) ??
    (rule.kind === 'at-me' ? matchAtMePrefix(event.content, rule.prefix) : null)
  return accepted ? { accepted, reason: null } : { accepted: null, reason: 'prefix' }
}

export function acceptEvent(rule, event) {
  return evaluateEvent(rule, event).accepted
}

export function buildSimulationEvent(rule, content) {
  if (!rule?.enabled) throw new Error('请选择一个已启用的规则')
  if (typeof content !== 'string' || !content.trim()) throw new Error('请输入模拟消息内容')
  const trimmed = content.trim()
  if (trimmed.length > MAX_MESSAGE_CHARS) throw new Error(`模拟消息不能超过 ${MAX_MESSAGE_CHARS} 字`)
  const targets = ruleTargets(rule)
  const allow = rule.kind === 'sender' ? [] : ruleAllowedSenders(rule)
  let conversation_id
  let sender_open_dingtalk_id
  let type
  if (rule.kind === 'group') {
    if (!targets.length) throw new Error('指定群聊规则尚未选择群')
    conversation_id = targets[0]
    sender_open_dingtalk_id = allow[0] || `sim-sender-${rule.id}`
    type = 'user_im_message_receive_group'
  } else if (rule.kind === 'all-group') {
    conversation_id = `sim-group-${rule.id}`
    sender_open_dingtalk_id = allow[0] || `sim-sender-${rule.id}`
    type = 'user_im_message_receive_group_all'
  } else if (rule.kind === 'sender') {
    if (!targets.length) throw new Error('指定发送人规则尚未选择联系人')
    sender_open_dingtalk_id = targets[0]
    conversation_id = `sim-direct-${rule.id}`
    type = 'user_im_message_receive_user'
  } else if (rule.kind === 'all-direct') {
    conversation_id = `sim-direct-${rule.id}`
    sender_open_dingtalk_id = allow[0] || `sim-sender-${rule.id}`
    type = 'user_im_message_receive_o2o_all'
  } else {
    conversation_id = targets[0] || `sim-at-${rule.id}`
    sender_open_dingtalk_id = allow[0] || `sim-sender-${rule.id}`
    type = 'user_im_message_receive_at'
  }
  const trigger = parsePrefixes(rule.prefix)[0] ?? ''
  const body = trigger && !matchPrefix(trimmed, rule.prefix) ? `${trigger} ${trimmed}` : trimmed
  const event = {
    type,
    message_id: `sim_${Date.now()}_${randomUUID().slice(0, 8)}`,
    conversation_id,
    sender_open_dingtalk_id,
    sender: '模拟测试',
    content: body
  }
  if (!acceptEvent(rule, event)) throw new Error('模拟消息不满足规则，请检查触发前缀和白名单')
  return event
}

export function jobKey(profile, event) {
  const normalized = normalizeEvent(event)
  return createHash('sha256').update(JSON.stringify([profile, normalized?.conversation_id ?? '', normalized?.message_id ?? ''])).digest('hex')
}

export function sessionKey(job) {
  return createHash('sha256').update(JSON.stringify([job.profile, job.ruleId, job.bot, job.conversation, job.sender])).digest('hex')
}

export function findAnswer(messages, requestId, chat) {
  for (const message of messages) {
    const thread = message.thread_id ?? message.threadId
    const from = message.from_handle ?? message.from
    if (message.type !== 'status' || thread !== requestId || from !== `orca_session_id:${chat}`) continue
    let payload
    try { payload = typeof message.payload === 'string' ? JSON.parse(message.payload) : message.payload } catch { continue }
    if (payload?.requestId === requestId && payload.botAnswer && typeof message.body === 'string' && message.body.trim()) return message.body
  }
  return null
}

export function findTranscriptAnswer(transcript, requestId) {
  if (!transcript || typeof transcript !== 'object' || transcript.state !== 'done') return null
  const entries = Array.isArray(transcript.entries) ? transcript.entries : []
  let start = -1
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]
    if (entry?.kind === 'message' && entry.role === 'user' &&
        typeof entry.text === 'string' && entry.text.includes(requestId)) {
      start = index
    }
  }
  if (start < 0) return null
  let answer = null
  for (let index = start + 1; index < entries.length; index += 1) {
    const entry = entries[index]
    if (entry?.kind === 'message' && entry.role === 'user') break
    if (entry?.kind === 'message' && entry.role === 'assistant' &&
        typeof entry.text === 'string' && entry.text.trim()) {
      answer = entry.text
    }
  }
  return answer
}

export function findTranscriptFailure(transcript, requestId) {
  if (!transcript || typeof transcript !== 'object') return null
  const entries = Array.isArray(transcript.entries) ? transcript.entries : []
  let start = -1
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]
    if (entry?.kind === 'message' && entry.role === 'user' &&
        typeof entry.text === 'string' && entry.text.includes(requestId)) {
      start = index
    }
  }
  if (start < 0) return null
  for (let index = start + 1; index < entries.length; index += 1) {
    const entry = entries[index]
    if (entry?.kind === 'message' && entry.role === 'user') break
    if (entry?.kind === 'error' && typeof entry.text === 'string' && entry.text.trim()) {
      return entry.text.trim()
    }
  }
  return null
}

export function replyArgs(job) {
  return ['--profile', job.profile, 'chat', '+messages-reply', '--as', 'user',
    '--message-id', job.message,
    '--content', '-', '--body-stdin', '--ai-tag=true', '--wait-delivery',
    '--idempotency-key', job.id, '--yes', '--format', 'json']
}

function isExecutable(path, platform = process.platform) {
  if (!existsSync(path)) return false
  try {
    if (platform === 'win32') return statSync(path).isFile()
    accessSync(path, constants.X_OK)
    return statSync(path).isFile()
  } catch {
    return false
  }
}

export function resolveExecutable(command, options = {}) {
  if (!command) return command
  const platform = options.platform ?? process.platform
  const home = options.home ?? homedir()
  const envPath = options.envPath ?? process.env.PATH ?? ''
  if (command.includes('/') || command.includes('\\')) return isExecutable(command, platform) ? command : command
  const extensions = platform === 'win32'
    ? (options.pathExt ?? process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
    : ['']
  const directories = [
    ...envPath.split(delimiter),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    join(home, '.local', 'bin'),
    join(home, 'bin'),
    '/usr/bin',
    '/bin'
  ].filter(Boolean)
  const unique = [...new Set(directories)]
  for (const directory of unique) {
    for (const extension of extensions) {
      const candidate = join(directory, command + extension)
      if (isExecutable(candidate, platform)) return candidate
    }
  }
  return command
}

function sanitizeCliMessage(value) {
  if (typeof value !== 'string') return ''
  return value
    .replace(/\x1b\[[0-9;]*m/g, '')
    .replace(/\bBearer\s+[A-Za-z0-9._~+\/=-]+/gi, 'Bearer [已隐藏]')
    .replace(/\b(token|secret|password|authorization)\s*[:=]\s*\S+/gi, '$1=[已隐藏]')
    .replace(/\b[A-Za-z0-9_-]{24,}\b/g, match => /[0-9]/.test(match) && /[A-Za-z]/.test(match) ? '[已隐藏]' : match)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240)
}

function extractCliError(envelope) {
  if (!envelope || typeof envelope !== 'object') return ''
  const candidates = [
    envelope.error,
    envelope.error?.message,
    envelope.message,
    envelope.result?.error,
    envelope.result?.message
  ]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return sanitizeCliMessage(candidate)
  }
  return ''
}

function runJson(binary, args, input = '', signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(resolveExecutable(binary), args, { shell: false, stdio: ['pipe', 'pipe', 'pipe'], signal })
    let stdout = ''
    let stderr = ''
    let size = 0
    const timer = setTimeout(() => child.kill('SIGTERM'), 65000)
    child.stdout.on('data', chunk => {
      size += chunk.length
      if (size > 4 * 1024 * 1024) child.kill('SIGTERM')
      else stdout += chunk
    })
    child.stderr.on('data', chunk => {
      if (stderr.length < 4096) stderr += chunk.toString('utf8').slice(0, 4096 - stderr.length)
    })
    child.stdin.on('error', () => {})
    child.stdin.end(input)
    child.on('error', error => {
      clearTimeout(timer)
      if (signal?.aborted || error?.name === 'AbortError') reject(new Error('CLI 已取消'))
      else reject(new Error('无法启动 CLI，请检查路径或停止状态'))
    })
    child.on('close', code => {
      clearTimeout(timer)
      let envelope = null
      try { envelope = JSON.parse(stdout) } catch {}
      if (code === 0 && envelope && envelope.ok !== false && envelope.success !== false && !envelope.error) {
        resolve(envelope.result ?? envelope.data ?? envelope)
        return
      }
      const detail = extractCliError(envelope) || sanitizeCliMessage(stderr)
      if (detail) reject(new Error(`CLI 失败${typeof code === 'number' && code !== 0 ? `（退出码 ${code}）` : ''}：${detail}`))
      else reject(new Error('CLI 未返回明确成功结果；请检查登录、权限和原会话，不会自动重试'))
    })
  })
}

export { runJson }

export function deliveryConfirmed(result) {
  const id = typeof result?.messageId === 'string' && result.messageId
    ? result.messageId
    : (typeof result?.openMessageId === 'string' ? result.openMessageId : '')
  return ['delivered', 'confirmed', 'success', 'sent', 'accepted'].includes(String(result?.deliveryStatus ?? '').toLowerCase()) &&
    id.length > 0
}

export function profileAuthState(profile, now = Date.now()) {
  if (!profile || typeof profile !== 'object') return null
  const status = typeof profile.status === 'string' ? profile.status.trim().toLowerCase() : ''
  const expiredStatus = ['expired', 'invalid', 'revoked', 'logged_out', 'unauthorized'].includes(status)
  const refreshExp = Date.parse(typeof profile.refreshExpAt === 'string' ? profile.refreshExpAt : '')
  const accessExp = Date.parse(typeof profile.expiresAt === 'string' ? profile.expiresAt : '')
  const expiry = Number.isFinite(refreshExp) ? refreshExp : (Number.isFinite(accessExp) ? accessExp : NaN)
  if (expiredStatus || (Number.isFinite(expiry) && expiry <= now)) {
    return { level: 'expired', message: '钉钉账号登录已过期，请在终端运行 dws auth login 重新登录。' }
  }
  if (Number.isFinite(expiry)) {
    const remaining = expiry - now
    const days = Math.ceil(remaining / 86400000)
    if (remaining <= AUTH_EXPIRY_WARNING_DAYS * 86400000) {
      return { level: 'expiring', message: `钉钉账号登录凭证将在 ${Math.max(1, days)} 天内过期，请尽快运行 dws auth login 续期。` }
    }
  }
  if (status && status !== 'active') return { level: 'expiring', message: `钉钉账号登录状态异常（${status}），请检查或运行 dws auth login。` }
  return null
}

export function normalizeProfiles(result, now = Date.now()) {
  const values = Array.isArray(result) ? result : (result?.profiles ?? result?.result?.profiles ?? [])
  const seen = new Set()
  const profiles = []
  for (const profile of Array.isArray(values) ? values : []) {
    if (!profile || typeof profile !== 'object') continue
    const value = typeof profile.profile === 'string'
      ? profile.profile
      : (profile.corpId && profile.userId ? `${profile.corpId}:${profile.userId}` : '')
    if (!value || seen.has(value)) continue
    seen.add(value)
    const corp = typeof profile.corpName === 'string' && profile.corpName ? profile.corpName : '钉钉组织'
    const user = typeof profile.userName === 'string' && profile.userName ? profile.userName : profile.userId ?? value
    const entry = { value, label: `${corp} / ${user}` }
    if (typeof profile.status === 'string' && profile.status) entry.status = profile.status.slice(0, 32)
    if (typeof profile.expiresAt === 'string' && profile.expiresAt) entry.expiresAt = profile.expiresAt.slice(0, 64)
    if (typeof profile.refreshExpAt === 'string' && profile.refreshExpAt) entry.refreshExpAt = profile.refreshExpAt.slice(0, 64)
    const auth = profileAuthState(profile, now)
    if (auth) {
      entry.auth = auth.level
      entry.authMessage = auth.message
    }
    profiles.push(entry)
  }
  return profiles
}

export function normalizeBots(result) {
  const values = Array.isArray(result) ? result : (result?.bots ?? result?.result?.bots ?? [])
  const names = []
  const seen = new Set()
  for (const bot of Array.isArray(values) ? values : []) {
    const name = typeof bot === 'string' ? bot : (typeof bot?.name === 'string' ? bot.name : '')
    if (!name || seen.has(name)) continue
    seen.add(name)
    names.push(name)
  }
  return names
}

function discoveryLists(result, keys) {
  const candidates = Array.isArray(result) ? [result] : [result, result?.data, result?.result]
  const lists = []
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) {
      lists.push(candidate)
      continue
    }
    if (!candidate || typeof candidate !== 'object') continue
    for (const key of keys) {
      if (Array.isArray(candidate[key])) lists.push(candidate[key])
    }
  }
  return lists
}

function firstString(item, fields) {
  for (const field of fields) {
    if (typeof item?.[field] === 'string' && item[field].trim()) return item[field].trim()
  }
  return ''
}

function cleanHighlight(value) {
  return typeof value === 'string' ? [...new Set(value.replace(/<\/?[A-Za-z][^>]*>/g, '').split(/[,，]/).map(part => part.replace(/\s+/g, ' ').trim()).filter(Boolean))].join('，') : ''
}

export function normalizeConversationNames(result) {
  const names = new Map()
  for (const list of discoveryLists(result, ['groups', 'chats', 'conversations', 'conversationList', 'items'])) {
    for (const item of list) {
      if (!item || typeof item !== 'object') continue
      const id = firstString(item, ['openConversationId', 'conversationId', 'open_conversation_id', 'conversation_id', 'id'])
      const name = cleanHighlight(firstString(item, ['name', 'title', 'conversationName', 'conversation_name']))
      if (id && name) names.set(id, { id, name })
      if (names.size >= MAX_DISCOVERY_OPTIONS) return [...names.values()]
    }
  }
  return [...names.values()]
}

export function normalizeGroups(result) {
  const groups = []
  const seen = new Set()
  for (const list of discoveryLists(result, ['groups', 'chats', 'conversations', 'conversationList', 'items'])) {
    for (const item of list) {
      if (!item || typeof item !== 'object') continue
      if (item.singleChat === true || item.single_chat === true) continue
      const conversationType = String(item.type ?? item.conversationType ?? item.chatMode ?? '').toLowerCase()
      if (['direct', 'single', 'singlechat', 'o2o', 'p2p'].includes(conversationType)) continue
      const id = firstString(item, [
        'openConversationId', 'conversationId', 'open_conversation_id', 'conversation_id', 'id'
      ])
      if (!id || seen.has(id)) continue
      seen.add(id)
      const rawCount = item.memberCount ?? item.member_count ?? item.memberNum
      const memberCount = typeof rawCount === 'number' && Number.isFinite(rawCount) && rawCount >= 0
        ? Math.floor(rawCount)
        : undefined
      const lastMessageAt = firstString(item, [
        'lastMsgCreateAt', 'lastMessageAt', 'latestMessageTime', 'lastMessageTime', 'last_message_time'
      ])
      const group = {
        id,
        name: cleanHighlight(firstString(item, ['name', 'title', 'conversationName', 'conversation_name'])) || id
      }
      if (memberCount !== undefined) group.memberCount = memberCount
      if (lastMessageAt) group.lastMessageAt = lastMessageAt
      groups.push(group)
      if (groups.length >= MAX_DISCOVERY_OPTIONS) return groups
    }
  }
  return groups
}

function lastMessageTimestamp(group) {
  const value = Date.parse(group?.lastMessageAt ?? '')
  return Number.isFinite(value) ? value : 0
}

export function mergeGroupOptions(...lists) {
  const byId = new Map()
  for (const list of lists) {
    for (const group of Array.isArray(list) ? list : []) {
      if (!group || typeof group.id !== 'string' || !group.id) continue
      const existing = byId.get(group.id)
      if (!existing) {
        byId.set(group.id, { ...group })
        continue
      }
      if (group.name && group.name !== group.id) existing.name = group.name
      if (group.memberCount !== undefined) existing.memberCount = group.memberCount
      if (group.lastMessageAt) existing.lastMessageAt = group.lastMessageAt
    }
  }
  return [...byId.values()].sort((first, second) => {
    const timeDiff = lastMessageTimestamp(second) - lastMessageTimestamp(first)
    if (timeDiff) return timeDiff
    return first.name.localeCompare(second.name, 'zh-CN')
  })
}

export function normalizePeople(result, source) {
  const people = []
  const seen = new Set()
  const lists = discoveryLists(result, ['users', 'friends', 'members', 'contacts', 'items'])
  for (const candidate of [result, result?.data, result?.result]) {
    if (!candidate || Array.isArray(candidate) || typeof candidate !== 'object') continue
    if (Array.isArray(candidate.deptUserList)) {
      lists.push(candidate.deptUserList.map(entry => {
        const info = entry?.userInfo
        return info && typeof info === 'object' ? info : entry
      }))
    }
  }
  for (const list of lists) {
    for (const item of list) {
      if (!item || typeof item !== 'object') continue
      const id = firstString(item, [
        'openDingTalkId', 'openDingtalkId', 'open_dingtalk_id', 'openDingTalkID', 'sender_open_dingtalk_id'
      ])
      if (!id || seen.has(id)) continue
      seen.add(id)
      const baseName = cleanHighlight(firstString(item, ['name', 'displayName', 'display_name', 'nickname', 'sender']))
      const nick = cleanHighlight(firstString(item, ['nick']))
      const cjk = /[\u3400-\u9fff]/
      const name = baseName && nick && cjk.test(nick) && !cjk.test(baseName)
        ? nick
        : (baseName || nick || id)
      const detail = cleanHighlight(firstString(item, ['title', 'role', 'department', 'deptName', 'orgName', 'mobile']))
      const person = { id, name }
      if (detail) person.detail = detail
      if (source) person.source = source
      people.push(person)
      if (people.length >= MAX_DISCOVERY_OPTIONS) return people
    }
  }
  return people
}

