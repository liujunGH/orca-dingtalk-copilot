# DingTalk Personal Copilot for Orca

[简体中文说明](README.zh-CN.md)

A free, unofficial Orca plugin (钉钉个人副驾驶) that routes selected DingTalk personal IM events to local Orca Bots and sends reviewed AI quote replies through the owner's personal account.

No enterprise robot or digital employee is created. Organization policy may still restrict CLI access, subscriptions and sending; this plugin does not bypass those controls.

## Screenshots

| Messages (Inbox & Review) | Rules (List & Priority) |
|---|---|
| <img src="docs/screenshots/messages.png" alt="Messages inbox and review card" width="320" /> | <img src="docs/screenshots/rules-list.png" alt="Rules list with drag reorder" width="320" /> |

| Rule Detail & Unified Picker | Settings & Safeguards |
|---|---|
| <img src="docs/screenshots/rule-detail.png" alt="Rule detail and unified group picker" width="320" /> | <img src="docs/screenshots/settings.png" alt="Settings, notifications and auto-reply safeguards" width="320" /> |

## UI and features

The panel has three tabs:

- **Messages (default)**: compact status line with one start/stop button and disabled-reason hint, clickable review/unknown/active count chips, one-row filter/search/refresh bar, separate received/reply blocks, review shortcuts (⌘/Ctrl+Enter), regenerate, copy session ID, open in Orca, cancel a running job, collapse/expand long messages, confirmed bulk ignore for 2+ reviews, clear ended history, and paginated history search.
- **Rules**: inline enable toggle, review/auto badges, scope/Bot/prefix preview and listener state per row; ⋯ menu offers duplicate (disabled copy), local test and delete with undo. Live inline validation, removable prefix chips with Enter/blur normalization, reply-instruction character counter, drag reorder (or Alt+↑/↓), and list/detail navigation with scroll restoration. Add, duplicate and local test open detail; only one enable toggle is visible. Common trigger/reply fields appear before advanced session settings. Changes need saving and can be undone.
- **Settings**: DingTalk account, discovery refresh, review/alert desktop notifications and auto-start toggle, auto-reply cooldown and daily limit, CLI paths/timeouts, session reset, clear ended history, in-memory diagnostics for recent ignored/rejected events, and expired/expiring DingTalk login warnings with a copy-login-command action.

Reply drafts remain intact during live updates; counts update and a refresh hint appears. Empty unfiltered inboxes hide filters, and exhausted history hides load-more. Session resets require inline confirmation. Save configuration with Cmd/Ctrl+S. Settings shows today’s retained automatic-send attempts (including unconfirmed outcomes); clearing history also removes those records. Discovered names are cached per account in worker memory and exact repeated comma-separated names are deduplicated. Pickers adapt to content and viewport; the supplemental group-member action is inside the sender allowlist.

Key behavior:

- Discover DingTalk accounts, Orca Bots, joined groups, recent direct-chat contacts, current-department company colleagues (including direct sub-departments) and personal friends. Sender pickers show these contacts by default without selecting a group first, with source filtering (all/recent/company/friend/group members), full company directory search, and a footer action to read selected group members inside allowlists. Discovery loads a fast phase then a cached full phase, with manual refresh under Settings.
- Group and person pickers use a unified container: an outer field header with selected count and clear action, followed inside the border by removable selected chips, a single-row search + sort/source-filter toolbar, a strict-match candidate list with compact relative timestamps, and a light status/refresh footer. Group choices default to newest-first and can switch to group name or member count (descending).
- Five explicit listen scopes: selected groups, all groups, selected senders, all direct chats and mentions of me. Selected-group/sender rules require at least one target; mention rules support an optional group filter.
- Non-sender scopes accept an optional sender allowlist. Empty means no sender restriction.
- Rules sharing a scope share one `dws event +listen-im` process. When one event matches multiple rules, the first rule in list order wins.
- Rules support multiple trigger prefixes separated by commas, Chinese commas/dunhao or semicolons (up to 20; longest match wins), with live chips in the editor. Matching is case-insensitive and separator-tolerant: `#ai question`, `#AI: question` and `#ai` followed by a newline work, while `#aihello` does not. Mention rules may leave the prefix empty.
- Local simulation runs saved rule → simulated message → Orca Bot → draft without starting listeners or sending to DingTalk. Simulation stays in review even for `auto` rules.
- Session mode per rule:
  - `continuous`: reuse a Bot chat keyed by account + rule + Bot + conversation + sender; supports per-job reset or clearing all mappings.
  - `single`: start a fresh Bot chat for every message and do not store a session mapping.
- Optional per-rule reply instructions (up to 1000 characters) are included in the Bot prompt; they do not grant new local permissions.
- Different Bots can run concurrently. The same Bot is serial, and the same conversation never overlaps.
- Saving while running hot-updates listeners by scope: rule-only changes do not restart listeners, added/removed scopes start/stop individually, and only account/CLI path changes restart everything. Current Bot work is not aborted. If no rule is enabled, listeners stop and task history remains.
- Unexpected listener exits reconnect with 3s/10s/30s/60s backoff (5 consecutive failures stop retries and alert); optional auto-start on Orca launch is off by default.
- Review drafts and alert/connection notifications have independent desktop-notification switches. The status bar warns on reconnect/error states and unknown tasks; clicking it opens Rules. The Messages header shows ready/reconnecting/error counts.
- Optional auto-reply protection enforces a per-conversation cooldown (0–86400s) and daily auto-send limit (0–10000); held auto replies become review items with a reason.
- Errors record a stage (Bot/timeout/response/send/rule/storage/other) and redact tokens, Bearer values, long secrets and local home paths. Settings keeps the last 20 ignored/unmatched diagnostics.
- Only unknown jobs with proven pre-send `bot`, `timeout` or `response` failures can be regenerated; send/storage/ambiguous failures remain blocked. Unknown outcomes are held for inspection with a redacted failure reason and never automatically retried. A continuous session is blocked until the task is dismissed or verified. Ended history can be cleared while preserving review/unknown/active tasks and session mappings.
- The resident worker starts stopped after Orca restarts unless auto-start is enabled; unfinished tasks are never replayed. No Orca workdir is required; Bot project binding supplies context.

## Install

Requires Orca >= 1.4.311, an authenticated official `dws` and a local Bot. macOS/Linux are the initial targets; Windows is unverified. CLI contracts were checked against DWS v1.0.69.

```sh
orca plugin validate .
orca plugin dev load .
```

Review the printed permissions and approve the exact fingerprint. Open **钉钉个人副驾驶**, choose the discovered account under Settings, add a rule under Rules, save, then start under Messages.

The worker runs with your OS user's access; `storage:own` is not an OS sandbox. Replies use your identity with an AI disclosure. Review gates DingTalk sending, not the Bot's own tools.

## Scopes

| Scope | Targets | Listener |
|---|---|---|
| Selected groups `group` | At least one group, multi-select | One `group` listener per group |
| All groups `all-group` | None | One `all-group` listener |
| Selected senders `sender` | At least one contact, multi-select | One `sender` listener per person |
| All direct chats `all-direct` | None | One `all-direct` listener |
| Mentions `at-me` | Optional group filter | One `at-me` listener |

Real round-trip testing still needs a second DingTalk account in a dedicated test chat because DWS filters messages sent by the current account. Auto mode authorizes direct sending for that rule.

## Storage and limits

At most 20 rules, 20 simultaneous listener scopes, 20 targets per rule, 20 trigger prefixes per rule and 100 allowlisted senders. The plugin keeps at most 20 unfinished/review/unknown tasks, 120 tasks total, 5000 dedupe keys and 200 session mappings. Historical question/answer fields are trimmed after terminal states to fit Orca's 256KB per-value and 5MB total plugin storage limits. Data is split across keys.

Legacy single-key `runtime`, singular rule `target` and old empty-target enabled rules migrate on load: empty enabled group rules become `all-group`; empty enabled sender rules become `all-direct`. Legacy `workdir` is dropped. Resetting a session removes only the Bot chat mapping, not Orca chat history.

## Verification

```sh
npm test
orca plugin test .
orca plugin check . --json
orca plugin validate . --json
```

Tests cover configuration migration, all five scopes, prefix handling, listener args, simulation, fake-CLI discovery, reviewed/auto replies, session reset, scoped hot-save diff, listener reconnect/auto-start, auto-reply protection, notification switches, diagnostics, cancel/retry/open-chat, error redaction, login-expiry state, clear-history semantics, per-Bot/per-conversation scheduling, unknown dismissal, drag/keyboard rule ordering and panel model helpers. A local Playwright/Chrome-mocked harness exercises all new panel interactions and captures screenshots. **No real DingTalk messages are sent by tests.** Live subscriptions and delivery still need a dedicated test conversation.

No runtime npm dependencies, build step, credentials, hardcoded accounts or telemetry. Data lives outside this source tree in Orca plugin storage.

See [configuration guide](README.zh-CN.md) and [release guide](RELEASE.md).

Design reference: [im-copilot](https://github.com/taobinxian/im-copilot), reimplemented without copying source. Built against official Orca CLI and DingTalk DWS contracts. Not endorsed by DingTalk or Orca.
