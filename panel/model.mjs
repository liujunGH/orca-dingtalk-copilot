export function reorderRules(rules, sourceId, targetId, after = false) {
  if (sourceId === targetId) return rules
  const source = rules.find(rule => rule.id === sourceId)
  if (!source || !rules.some(rule => rule.id === targetId)) return rules
  const next = rules.filter(rule => rule.id !== sourceId)
  const index = next.findIndex(rule => rule.id === targetId) + (after ? 1 : 0)
  next.splice(index, 0, source)
  return next.every((rule, i) => rule === rules[i]) ? rules : next
}
export function ids(value) {
  return [...new Set(String(value || '').split(/[,，、\r\n]+/).map(item => item.trim()).filter(Boolean))]
}
export function mergeOptions(current, incoming) {
  const result = new Map(current.map(item => [item.id, item]))
  for (const item of incoming) result.set(item.id, { ...result.get(item.id), ...item })
  return [...result.values()]
}
export function accountRules(rules) {
  return rules.map(rule => ({ ...rule, enabled: false, targets: [], allowedSenders: '' }))
}

export function pruneLabels(config) {
  const used = new Set()
  if (config.profile) used.add(config.profile)
  for (const rule of config.rules || []) {
    for (const id of rule.targets || []) used.add(id)
    for (const id of ids(rule.allowedSenders)) used.add(id)
  }
  const labels = Object.fromEntries(Object.entries(config.labels || {}).filter(([id]) => used.has(id)))
  return { ...config, labels }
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

export const MAX_PREFIXES = 20
export const MAX_REPLY_PROMPT_CHARS = 1000
const AI_REPLY_PREFIX = '【AI助手回复，非本人】'

export function normalizePrefixText(value) {
  return parsePrefixes(value).join(', ')
}

export function removePrefix(value, index) {
  return parsePrefixes(value).filter((_, position) => position !== index).join(', ')
}

export function duplicateRule(rule, newId) {
  return {
    ...rule,
    id: newId,
    name: `${rule.name || '规则'} 副本`.slice(0, 256),
    enabled: false,
    targets: [...(rule.targets || [])]
  }
}

export function validateRuleDraft(rule) {
  const issues = []
  if (!rule) return issues
  const prefixes = parsePrefixes(rule.prefix || '')
  if (rule.enabled) {
    if (!String(rule.name || '').trim()) issues.push('请填写规则名称。')
    if (!String(rule.bot || '').trim()) issues.push('请选择或手动填写 Orca Bot。')
    if (rule.kind === 'group' && !(rule.targets || []).length) issues.push('指定群聊规则请至少选择一个群。')
    if (rule.kind === 'sender' && !(rule.targets || []).length) issues.push('指定发送人规则请至少选择一位联系人。')
    if (rule.kind !== 'at-me' && !prefixes.length) issues.push('该监听范围请至少填写一个触发前缀。')
  }
  const rawPrefix = String(rule.prefix || '')
  if (rawPrefix.length > 256) issues.push('触发前缀过长（最多 256 字）。')
  if (prefixes.length > MAX_PREFIXES) issues.push(`触发前缀最多 ${MAX_PREFIXES} 个（当前 ${prefixes.length} 个）。`)
  if (rawPrefix.trim().startsWith(AI_REPLY_PREFIX) || prefixes.some(trigger => trigger.startsWith(AI_REPLY_PREFIX))) {
    issues.push('触发前缀不能使用 AI 回复标记。')
  }
  if (String(rule.replyPrompt || '').length > MAX_REPLY_PROMPT_CHARS) {
    issues.push(`回复要求不能超过 ${MAX_REPLY_PROMPT_CHARS} 字。`)
  }
  if (rule.matchMode !== undefined && !['prefix', 'contains'].includes(rule.matchMode)) {
    issues.push('触发词匹配方式无效。')
  }
  return issues
}

export function profileWarning(profiles, profileValue) {
  if (!profileValue) return null
  const profile = (profiles || []).find(item => item.value === profileValue)
  if (!profile?.auth) return null
  return {
    level: profile.auth,
    message: profile.authMessage || (profile.auth === 'expired'
      ? '钉钉账号登录已过期，请在终端运行 dws auth login 重新登录。'
      : '钉钉账号登录即将过期，请尽快运行 dws auth login 续期。')
  }
}


export function readableName(value) {
  const parts = [...new Set(String(value || '').split(/[,，]/).map(part => part.replace(/\s+/g, ' ').trim()).filter(Boolean))]
  return parts.filter(part => !parts.some(other => other !== part && other.endsWith(` ${part}`))).join('，')
}

export function formatShortTime(value, now = new Date()) {
  if (!value) return ''
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  const pad = n => String(n).padStart(2, '0')
  const hm = `${pad(date.getHours())}:${pad(date.getMinutes())}`
  const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
  if (sameDay(date, now)) return `今天 ${hm}`
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)
  if (sameDay(date, yesterday)) return `昨天 ${hm}`
  const md = `${pad(date.getMonth() + 1)}/${pad(date.getDate())}`
  return date.getFullYear() === now.getFullYear() ? md : `${date.getFullYear()}/${md}`
}
