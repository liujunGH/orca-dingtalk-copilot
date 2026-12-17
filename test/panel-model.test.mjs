import test from 'node:test'
import assert from 'node:assert/strict'
import {
  reorderRules, ids, mergeOptions, accountRules, pruneLabels, parsePrefixes,
  normalizePrefixText, removePrefix, duplicateRule, validateRuleDraft, profileWarning
} from '../panel/model.mjs'

const rules = ['a', 'b', 'c', 'd'].map(id => ({ id, name: id, enabled: true, targets: [id], allowedSenders: '' }))

test('rule reorder moves before or after a target without losing rules', () => {
  assert.deepEqual(reorderRules(rules, 'a', 'c').map(rule => rule.id), ['b', 'a', 'c', 'd'])
  assert.deepEqual(reorderRules(rules, 'a', 'c', true).map(rule => rule.id), ['b', 'c', 'a', 'd'])
  assert.deepEqual(reorderRules(rules, 'd', 'a').map(rule => rule.id), ['d', 'a', 'b', 'c'])
  assert.deepEqual(reorderRules(rules, 'c', 'b', true).map(rule => rule.id), ['a', 'b', 'c', 'd'])
  assert.equal(reorderRules(rules, 'a', 'a'), rules)
  assert.equal(reorderRules(rules, 'a', 'missing'), rules)
})

test('rule reorder is stable for a no-op move', () => {
  assert.equal(reorderRules(rules, 'b', 'c'), rules)
  assert.equal(reorderRules(rules, 'b', 'a', true), rules)
})

test('ids splits delimiters and deduplicates preserving order', () => {
  assert.deepEqual(ids('u1, u2，u1、\nu3\r\nu2'), ['u1', 'u2', 'u3'])
  assert.deepEqual(ids(''), [])
  assert.deepEqual(ids(null), [])
})

test('mergeOptions keeps existing order and merges fields by id', () => {
  const merged = mergeOptions([{ id: 'a', name: 'A', source: 'friend' }, { id: 'b', name: 'B' }], [{ id: 'a', name: 'A2', detail: 'd' }, { id: 'c', name: 'C' }])
  assert.deepEqual(merged, [
    { id: 'a', name: 'A2', source: 'friend', detail: 'd' },
    { id: 'b', name: 'B' },
    { id: 'c', name: 'C' }
  ])
})

test('accountRules disables rules and clears account-specific targets', () => {
  const result = accountRules([{ id: 'a', enabled: true, targets: ['g1'], allowedSenders: 'u1', name: 'keep' }])
  assert.deepEqual(result[0], { id: 'a', enabled: false, targets: [], allowedSenders: '', name: 'keep' })
  assert.equal(result[0] === accountRules(result)[0], false)
})

test('pruneLabels drops labels no longer referenced by the config', () => {
  const config = {
    profile: 'corp:me',
    rules: [{ targets: ['g1'], allowedSenders: 'u1,u2' }, { targets: ['g2'], allowedSenders: '' }],
    labels: { 'corp:me': 'Me', g1: 'Group', g2: 'G2', u1: 'U1', stale: 'Old' }
  }
  assert.deepEqual(pruneLabels(config).labels, { 'corp:me': 'Me', g1: 'Group', g2: 'G2', u1: 'U1' })
})

test('parsePrefixes splits comma/semicolon variants and dedupes case-insensitively', () => {
  assert.deepEqual(parsePrefixes('#ai, /bot，帮我; #AI；@我、'), ['#ai', '/bot', '帮我', '@我'])
  assert.deepEqual(parsePrefixes('  '), [])
  assert.deepEqual(parsePrefixes(undefined), [])
})

test('prefix helpers normalize, dedupe and remove chips', () => {
  assert.equal(normalizePrefixText(' #ai , /BOT，帮我, #AI '), '#ai, /BOT, 帮我')
  assert.equal(normalizePrefixText('  '), '')
  assert.equal(removePrefix('#ai, /bot, 帮我', 1), '#ai, 帮我')
  assert.equal(removePrefix('#ai', 0), '')
})

test('duplicateRule creates a disabled copy with a fresh id', () => {
  const source = { id: 'r1', name: '群规则', enabled: true, kind: 'group', targets: ['g1'], bot: 'Bot', prefix: '#ai ', allowedSenders: 'u1', mode: 'auto', sessionMode: 'continuous', replyPrompt: '简洁' }
  const copy = duplicateRule(source, 'r2')
  assert.equal(copy.id, 'r2')
  assert.equal(copy.name, '群规则 副本')
  assert.equal(copy.enabled, false)
  assert.deepEqual(copy.targets, ['g1'])
  assert.notEqual(copy.targets, source.targets)
  assert.equal(source.enabled, true)
})

test('validateRuleDraft reports inline issues for enabled rules', () => {
  const rule = { id: 'r1', name: '', enabled: true, kind: 'group', targets: [], bot: '', prefix: '', mode: 'review', sessionMode: 'continuous', replyPrompt: '' }
  const issues = validateRuleDraft(rule)
  assert.ok(issues.some(issue => issue.includes('规则名称')))
  assert.ok(issues.some(issue => issue.includes('Orca Bot')))
  assert.ok(issues.some(issue => issue.includes('至少选择一个群')))
  assert.ok(issues.some(issue => issue.includes('触发前缀')))
  assert.deepEqual(validateRuleDraft({ ...rule, enabled: false }), [])
  assert.ok(validateRuleDraft({ ...rule, enabled: true, name: 'ok', bot: 'Bot', targets: ['g'], prefix: Array.from({ length: 21 }, (_, i) => `#p${i}`).join(',') }).some(issue => issue.includes('最多 20')))
  assert.ok(validateRuleDraft({ ...rule, enabled: true, name: 'ok', bot: 'Bot', targets: ['g'], prefix: '【AI助手回复，非本人】' }).some(issue => issue.includes('AI 回复标记')))
  assert.ok(validateRuleDraft({ ...rule, enabled: true, name: 'ok', bot: 'Bot', targets: ['g'], prefix: '#ai', replyPrompt: 'a'.repeat(1001) }).some(issue => issue.includes('1000')))
  assert.ok(validateRuleDraft({ ...rule, enabled: true, name: 'ok', bot: 'Bot', targets: ['g'], prefix: 'bug', matchMode: 'bad' }).some(issue => issue.includes('匹配方式')))
  assert.deepEqual(validateRuleDraft({ ...rule, enabled: true, name: 'ok', bot: 'Bot', targets: ['g'], prefix: 'bug', matchMode: 'contains' }), [])
})

test('profileWarning picks auth warnings for the active profile', () => {
  const profiles = [
    { value: 'corp:a', label: 'A', auth: 'expired', authMessage: '已过期，请运行 dws auth login' },
    { value: 'corp:b', label: 'B' }
  ]
  assert.equal(profileWarning(profiles, 'corp:a').level, 'expired')
  assert.equal(profileWarning(profiles, 'corp:b'), null)
  assert.equal(profileWarning(profiles, 'corp:missing'), null)
})


test('readable names deduplicate repeated aliases without dropping distinct people', async () => {
  const { readableName } = await import('../panel/model.mjs')
  assert.equal(readableName('Alex Chen 陈明,陈明'), 'Alex Chen 陈明')
  assert.equal(readableName('Alice,Alice，Bob'), 'Alice，Bob')
  assert.equal(readableName('Alice Wang,Wang Li'), 'Alice Wang，Wang Li')
})

test('formatShortTime formats today, yesterday, same-year and past-year timestamps', async () => {
  const { formatShortTime } = await import('../panel/model.mjs')
  const now = new Date(2026, 11, 17, 14, 30, 0)
  assert.equal(formatShortTime(new Date(2026, 11, 17, 9, 5, 0), now), '今天 09:05')
  assert.equal(formatShortTime(new Date(2026, 11, 16, 18, 45, 0), now), '昨天 18:45')
  assert.equal(formatShortTime(new Date(2026, 10, 3, 10, 0, 0), now), '11/03')
  assert.equal(formatShortTime(new Date(2025, 0, 8, 10, 0, 0), now), '2025/01/08')
  assert.equal(formatShortTime('', now), '')
  assert.equal(formatShortTime('invalid', now), '')
})
