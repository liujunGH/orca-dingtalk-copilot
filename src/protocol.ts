export type RuleKind = 'group' | 'all-group' | 'direct' | 'sender' | 'all-direct' | 'at-me'
export type SessionMode = 'continuous' | 'topic' | 'single'
export type MatchMode = 'prefix' | 'contains' | 'regex'
export type Rule = {
  id: string; name: string; enabled: boolean; kind: RuleKind
  targets: string[]; bot: string; prefix: string; excludeWords?: string; allowedSenders: string
  mode: 'review' | 'auto' | 'exec'; sessionMode: SessionMode; matchMode: MatchMode; replyPrompt: string
  targetChatId?: string; expiresAt?: string
  priority?: number; exclusive?: boolean; blockDeployBroadcast?: boolean; excludePatterns?: string[]
}
export type RuleListItem = Rule & { listenerStatus: string }
export type ListRulesResult = { running: boolean; profile: string; rules: RuleListItem[] }
export type UpsertRuleInput = { rule: Partial<Rule> & { id: string }; labels?: Record<string, string>; autoStart?: boolean }
export type UpsertRuleResult = {
  ok: true; action: 'created' | 'updated'; rule: Rule
  running: boolean; listeners: Record<string, string>; notice: string
}
export type RemoveRuleInput = { id: string }
export type RemoveRuleResult = {
  ok: true; removed: boolean; remainingCount: number
  running: boolean; listeners: Record<string, string>
}
export type MediaRef = {
  mediaId: string; messageId: string; conversationId: string; label?: string
}
export type Config = {
  profile: string; dwsPath: string; orcaPath: string
  timeoutSeconds: number; rules: Rule[]; labels?: Record<string, string>
  notifyReview?: boolean; notifyAlerts?: boolean; autoStart?: boolean
  autoCooldownSeconds?: number; autoDailyLimit?: number; autoAckReaction?: boolean
  aiReplyPrefix?: string
}
export type FixStatus = 'none' | 'dismissed' | 'working' | 'ready' | 'sent' | 'failed'
export type Job = {
  id: string; ruleId: string; ruleName: string; bot: string; profile: string
  conversation: string; sender: string; message: string; question: string
  answer: string; status: string; createdAt: string; historyTrimmed?: boolean
  simulated?: boolean; senderName?: string; conversationName?: string; hasSession?: boolean
  sessionMapped?: boolean; sessionChat?: string; error?: string; errorStage?: string
  auto?: boolean; autoHeld?: 'cooldown' | 'daily-limit'; execOnly?: boolean; manualTrigger?: boolean
  sourceMessageIds?: string[]; mediaRefs?: MediaRef[]
  mediaFiles?: string[]; mediaErrors?: string[]
  requestId?: string; manualInterjection?: boolean; reviewNote?: string; skipReason?: string
  issueKeys?: string[]; quotedMessageId?: string; quotedText?: string; replyMessageId?: string
  internalNotes?: string
  syncedNotes?: string; syncedAt?: string
  correctionStatus?: 'draft' | 'sent' | 'failed'; correctionAnswer?: string
  correctionNote?: string; correctionError?: string
  correctionReplyMessageId?: string; correctionSeq?: number
  fixStatus?: FixStatus; fixSessionChat?: string; fixRequestId?: string
  fixAnswer?: string; fixInternal?: string; fixError?: string
  fixReplyMessageId?: string; fixStartedAt?: string
}
export type JobCounts = {
  review: number; unknown: number; active: number; total: number
}
export type GroupOption = {
  id: string; name: string; memberCount?: number; lastMessageAt?: string
}
export type PersonOption = {
  id: string; name: string; detail?: string
  source?: 'friend' | 'company' | 'group' | 'recent'
}
export type ProfileOption = {
  value: string; label: string; status?: string; expiresAt?: string; refreshExpAt?: string
  auth?: 'expired' | 'expiring'; authMessage?: string
}
export type DiagnosticEntry = {
  id?: string; at: string; conversation: string; sender?: string; senderName?: string
  conversationName?: string; ruleName?: string; suggestedRuleId?: string; triggerable?: boolean
  exclusiveSkip?: boolean
  reason: string; preview?: string; messageId?: string
}
export type FilteredEntry = {
  messageId: string; ruleId: string; conversation: string; senderName: string
  reason: string; reasonCode?: 'deploy-broadcast' | 'exclude-pattern'
  pattern?: string; preview: string; filteredAt: string
  eventSnapshot?: (Record<string, unknown> & { truncated?: boolean }) | null
  replayedAt?: string | null; replayError?: string | null; canReplay?: boolean
}
export type ReplayFilteredItem = {
  messageId: string; ruleId?: string; ok: boolean; skipped?: boolean
  message?: string; error?: string; jobId?: string
}
export type ReplayFilteredResult = {
  results: ReplayFilteredItem[]; okCount: number; failCount: number
}
export type InspectResult = {
  profiles: ProfileOption[]
  bots: string[]
  groups: GroupOption[]
  people: PersonOption[]
  issues?: string[]
  partial?: boolean
}
export type Snapshot = {
  config: Config; jobs: Job[]; counts: JobCounts
  running: boolean; listeners: Record<string, string>; notice: string
  autoUsageToday?: number
  diagnostics?: DiagnosticEntry[]
  filtered?: FilteredEntry[]
}
declare module 'orca' {
  interface PluginRequests {
    'bridge.navigation': { output: string | null }
    'bridge.state': { output: Snapshot }
    'bridge.stageDraft': {
      input: { config: Config; base: Config; dirty: boolean; selected: string }
      output: null
    }
    'bridge.readDraft': { output: { config: Config; base: Config; dirty: boolean; selected: string } | null }
    'bridge.jobs': {
      input: { exclude?: string[]; status?: string; query?: string }
      output: { jobs: Job[]; total: number; hasMore: boolean }
    }
    'bridge.save': { input: Config; output: Snapshot }
    'bridge.start': { output: Snapshot }
    'bridge.stop': { output: Snapshot }
    'bridge.approve': { input: { id: string; answer: string }; output: Snapshot }
    'bridge.reject': { input: { id: string }; output: Snapshot }
    'bridge.rejectAll': { input: { status?: 'review' }; output: Snapshot }
    'bridge.cancelJob': { input: { id: string }; output: Snapshot }
    'bridge.retryJob': { input: { id: string }; output: Snapshot }
    'bridge.syncResult': { input: { id: string }; output: Snapshot }
    'bridge.sendCorrectionReply': { input: { id: string; answer: string }; output: Snapshot }
    'bridge.handoffFix': { input: { id: string; note?: string }; output: Snapshot }
    'bridge.dismissFix': { input: { id: string }; output: Snapshot }
    'bridge.syncFix': { input: { id: string }; output: Snapshot }
    'bridge.sendFixReply': { input: { id: string; answer: string }; output: Snapshot }
    'bridge.cancelFix': { input: { id: string }; output: Snapshot }
    'bridge.openChat': { input: { jobId: string }; output: Snapshot }
    'bridge.clearHistory': { input?: { confirm?: boolean }; output: Snapshot }
    'bridge.resetSession': { input: { jobId?: string; all?: boolean }; output: Snapshot }
    'bridge.dismissUnknown': { input?: { id?: string }; output: Snapshot }
    'bridge.inspect': {
      input?: { profile?: string; fast?: boolean; refresh?: boolean }
      output: InspectResult
    }
    'bridge.searchGroups': {
      input: { profile?: string; query: string }
      output: { groups: GroupOption[]; issues?: string[] }
    }
    'bridge.searchUsers': {
      input: { profile?: string; query: string }
      output: { people: PersonOption[]; issues?: string[] }
    }
    'bridge.listMembers': {
      input: { profile?: string; groupId: string }
      output: { people: PersonOption[]; issues?: string[] }
    }
    'bridge.simulate': { input: { ruleId?: string; content: string }; output: Snapshot }
    'bridge.triggerDiagnostic': { input: { id: string; ruleId: string }; output: Snapshot }
    'bridge.listRules': { output: ListRulesResult }
    'bridge.upsertRule': { input: UpsertRuleInput; output: UpsertRuleResult }
    'bridge.removeRule': { input: RemoveRuleInput; output: RemoveRuleResult }
    'bridge.listFiltered': { input?: { limit?: number }; output: { records: FilteredEntry[]; total: number } }
    'bridge.replayFiltered': {
      input?: { messageIds?: string[]; all?: boolean; force?: boolean }
      output: ReplayFilteredResult
    }
    'bridge.clearFiltered': { output: Snapshot }
  }
  interface PluginPanelEvents { 'bridge.changed': Snapshot; 'bridge.navigate': { tab: string } }
}
