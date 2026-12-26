# 定制版说明（Fork）

本仓库是上游 [`wds980312/orca-dingtalk-copilot`](https://github.com/wds980312/orca-dingtalk-copilot) 的独立定制版，开发分支 `custom/direct-copilot`（`main` 同步指向当前发行版源码），插件身份：

- `orca-plugin.json` `id`：`dingtalk-copilot-direct`
- 本机 dev 加载后的插件键：`local.dingtalk-copilot-direct`
- 发行版本：`0.2.1`（tag `v0.2.1`，GitHub Release：<https://github.com/liujunGH/orca-dingtalk-copilot/releases/tag/v0.2.1>）
- 仓库：<https://github.com/liujunGH/orca-dingtalk-copilot>

发行安装：`orca plugin install liujunGH/orca-dingtalk-copilot@v0.2.1`（或 Release URL）。暂不注册社区目录。若需配合 `watch.py` 命令行（走 `orca plugin dev request` 且默认插件键 `local.dingtalk-copilot-direct`），请使用 `orca plugin dev load` 开发目录加载。

基线为上游 v0.1.8（commit `bc499f7e8a39a6b561372595c0b6a67b9bf38d0e`），并保留原 PR 分支 `feat/direct-chat-and-atomic-rules` 上的全部定制能力。上游 PR #2 原样保留，不催促、不强推、不更新。

## 1. 我们的使用场景

- **规则命中后直达指定 Orca Bot 会话（Chat）自治**：`exec` 模式规则配置 `targetChatId` 后，命中消息通过 `orchestration send --chat <targetChatId>` 直接投递进指定 Bot 会话，由 Bot 自主处理、回复或分诊；投递成功即结束任务（fire-and-forget），不轮询等待 Bot 输出、不建新会话、不重命名、不写 `sessions` / `sessionPools`，不走人工逐条审核面板。提示词明确“不要回发插件或调用 `orchestration reply`，不要操作钉钉”。
- **原子规则管理与到期自动停用**：新增 `bridge.listRules`、`bridge.upsertRule`、`bridge.removeRule` 三个原子接口，支持按规则 ID 局部合并更新、`labels` 浅合并、按范围增量热生效（不重启其他监听、不打断进行中的 Bot 任务）；规则支持 `expiresAt`（严格 ISO-8601），到期后在加载/启动、每 60 秒巡检与事件匹配前自动置为 `enabled: false`，并增量回收监听范围。
- **长稳监听自愈**：监听进程退出按 `3s → 10s → 30s → 60s` 退避重连；第 5 次失败后进入每 5 分钟低频探活重试（仅首次桌面告警，恢复 `ready` 后清零计数并回到快速退避）；每 30 秒轻量墙钟 tick 检测系统休眠唤醒（相邻 tick 间隔 > 90 秒），仅当正在监听且存在活跃范围时逐个范围先优雅停止旧 `dws` 子进程再启动新进程，不中断 Bot 任务。
- **Windows 兼容**：`spawn` 统一设置 `windowsHide: true`；在 Windows 上对 `.cmd` / `.bat` 可执行文件自动启用 `shell: true`，其余场景维持 `shell: false`。

## 2. 合入的上游 v0.1.7 / v0.1.8 能力

合并 `upstream/main`（v0.1.8，`bc499f7e`）后同时保留：

- `excludeWords` 排除词过滤（工具类通知短语整条过滤，混合内容仍正常触发）。
- `[[NO_REPLY]]` / `[[REPLY]]` / `[[FIX_REPLY]]` 协议与内部标记防泄漏；双段回复（对外回复 + 内部排查记录）。
- Bug 修复交接工作流（`bridge.handoffFix`、`bridge.syncFix`、`bridge.sendFixReply`、`bridge.cancelFix`、`bridge.dismissFix` 等）与修复轮询。
- 回复后同步（post-reply sync）、纠正回复（`bridge.sendCorrectionReply`、`correctionStatus` 等字段）。
- 自定义 `aiReplyPrefix`（默认 `【AI助手回复，非本人】`，可配置、校验与防回流识别）。
- `analyzeTranscript` 跨请求读取边界防护（共享话题会话中只读取当前请求之后的回复，避免串台）与尾段落回退。

定制实现的 `targetChatId` 直推路径在调用 Bot 成功后直接以 `executed` 收尾，早于上游的回复解析与纠错逻辑；普通 `review` / `auto` / 非直推 `exec` 路径完整承接上游 v0.1.7 / v0.1.8 行为。

## 3. 与上游路线的差异

- 上游主线：人工审核面板 + 自动/审核回复 + Bug 修复交接工作流，面向“人审后发送”和“测试反馈到修复交付”的协作流。
- 本定制版主线：规则直达 Bot 会话自治（`exec` + `targetChatId`）+ 原子规则管理/到期回收 + 长期稳定监听自愈 + Windows 兼容，面向“0-token 实时事件触发、Bot 自主分诊、事完即删”的监听中枢场景。
- 两者可同时安装（插件 ID 与面板 ID 不同：`local.dingtalk-copilot-direct` 与 `local.dingtalk-personal-copilot`），但定位不同；本机迁移时只启用新插件，避免同账号同范围双监听重复消费消息。

## 4. 分发与维护约定

- 本仓库作为独立定制版分发，暂不注册 Orca 社区插件目录。
- 上游 PR #2（`wds980312/orca-dingtalk-copilot` 的 `feat/direct-chat-and-atomic-rules`，head `4ba6839`）原样保留，不催促、不强推、不改写 PR 分支；本定制工作仅在 `custom/direct-copilot` 分支进行，只推送到 `origin`。
- 许可证：上游 LICENSE 与版权头保留（MIT）；上游作者与版权归 `wds980312` 及贡献者所有，本 Fork 的定制改动同样以 MIT 发布，并在 `orca-plugin.json` 与 README 中注明上游署名及 Fork 定制。
- 本机从旧插件 `local.dingtalk-personal-copilot` 切换时，先导出旧 `storage.json`（含 `config` 规则与设置）到仓库外备份目录，卸载旧 dev 插件后再加载新插件并恢复配置，确保任何时刻只有一个插件在监听。

## 5. 本机开发与原子调用

```bash
# 校验与测试
npm test
orca plugin test .
orca plugin validate .

# 首次加载（按提示完成审批指纹）
orca plugin dev load . --approve <fingerprint>

# 卸载旧插件（避免双跑）
orca plugin dev unload /Users/liujun/mydevelop/orca-dingtalk-copilot
```

以下命令需先用 `orca plugin dev load` 将目录加载并审批为开发插件。旧版本地存储不会自动映射到新插件 ID，迁移时从旧 `storage.json` 的 `config` 键读出后写入新插件配置（`orca plugin dev request local.dingtalk-copilot-direct bridge.save --data '<完整 Config JSON>'`），再核对 `bridge.listRules` 与 `bridge.state`。

```bash
# 查看规则列表
orca plugin dev request local.dingtalk-copilot-direct bridge.listRules

# 新增规则（exec 模式直达指定会话；支持 chat: / orca_session_id: 前缀，服务端会规范化）
orca plugin dev request local.dingtalk-copilot-direct bridge.upsertRule --data '{
  "rule": {
    "id": "rule_ops_push",
    "name": "告警直达会话",
    "enabled": true,
    "kind": "group",
    "targets": ["cid_group_id"],
    "bot": "你的Bot",
    "prefix": "#ai ",
    "allowedSenders": "",
    "mode": "exec",
    "sessionMode": "single",
    "matchMode": "prefix",
    "replyPrompt": "",
    "targetChatId": "chat:你的OrcaChatID",
    "expiresAt": "2026-12-31T23:59:59+08:00"
  },
  "labels": { "cid_group_id": "示例群" },
  "autoStart": true
}'

# 局部更新已有规则（只需传要改的字段；可单独更新到期时间）
orca plugin dev request local.dingtalk-copilot-direct bridge.upsertRule --data '{
  "rule": { "id": "rule_ops_push", "expiresAt": "2026-12-31T23:59:59+08:00" }
}'

# 删除规则（原子回收对应监听范围）
orca plugin dev request local.dingtalk-copilot-direct bridge.removeRule --data '{"id": "rule_ops_push"}'
```

## 6. 关键字段与接口速查

- `Rule.targetChatId?: string`（默认 `''`）：仅 `mode === 'exec'` 允许非空；支持纯 chat ID 或 `chat:` / `orca_session_id:` 前缀（自动去除），长度 ≤ 128，不含空白与控制字符。
- `Rule.expiresAt?: string`（默认 `''`，合法时为 ISO-8601）：启用规则到期后自动停用并热回收监听。
- `bridge.listRules` → `{ running, profile, rules: [...] }`，每条含 `id/name/enabled/kind/targets/bot/targetChatId/mode/sessionMode/matchMode/prefix/allowedSenders/expiresAt/listenerStatus`。
- `bridge.upsertRule`：入参 `{ rule, labels?, autoStart? }`，返回 `{ ok, action, rule, running, listeners, notice }`。
- `bridge.removeRule`：入参 `{ id }`，返回 `{ ok, removed, remainingCount, running, listeners }`。
- 面板 `panel/model.mjs` 与 `panel/panel.js` 完整保留并透传 `targetChatId`、`expiresAt` 与上游 `excludeWords`；规则编辑器可查看及编辑对应字段。

## 7. v0.2.0-custom.2 增补

- **规则上限与计数**：`MAX_RULES` 由 20 放宽到 200；按是否有 `expiresAt` 区分常驻/临时（空 `expiresAt` 为常驻，非空为临时），面板规则区显示「常驻 x / 临时 y（共 z / 200）」，`watch.py list` 顶层新增 `summary: {total, permanent, temporary, maxRules}` 且保留原有字段。
- **priority + exclusive 防重叠**：规则新增 `priority`（有限数值，默认 0）与 `exclusive`（布尔，默认 false）。消息命中的所有规则中无 exclusive 时保持原有首条命中行为；存在 exclusive 时在命中的 exclusive 规则中按 priority 降序（同优先级按规则顺序）取第一条作为唯一投递规则，其余命中规则跳过并向诊断日志写入轻量记录；被跳过的消息不会进入其他规则的聚合批次，lookback 同时按规则过滤与全局 `seen` 去重排除已投递消息。
- **引用原文进入提示词**：交给 Bot 的 prompt 在「用户问题」前加入 `对方引用的原文（本条消息是对它的回复）：` 及 `job.quotedText`（有 `quotedSender` 时一并附上原消息发送人）。
- **入聚合前过滤部署播报与自定义排除正则**：新增 `blockDeployBroadcast`（布尔，默认 true，存量配置缺省规范化后默认开启）与 `excludePatterns`（字符串数组，默认 []，每条保存时复用触发正则安全校验、非法正则拒绝且不写入，自 v0.2.0-custom.3 起每条 trim 后至少 12 个字符）。过滤发生在原始入站消息进入聚合批次与 lookback 缓冲之前；v0.2.0-custom.3 起内置判定升级为多特征严格联合匹配（宁漏勿杀），普通讨论/引用/提问不误伤，并支持误拦记录完整原文补投（详见第 8 节）。

## 8. v0.2.0-custom.3 增补

- **严格部署卡片过滤（多特征 AND，宁漏勿杀）**：`isDeployBroadcast` 改为通用多特征严格 AND 匹配（不绑定项目名），共同硬门槛为消息开头 120 字符内存在 `消息id：` 卡片头。A 类「部署完成卡片」必须同时具备：① 卡片头；② 紧贴 `】` 的具体环境（`TEST/UAT/测试/预发`）加 `部署完成` 标题（后接换行或卡片字段分隔，普通「部署完成后/部署完成不了」不命中）；③ `**项目**`；④ `**环境**`；⑤ `完成时间`/`发布单元`/`**任务**`/`TASK-` 之一，缺任一项不拦。B 类「合并部署卡片」必须同时具备：① 卡片头；② `【合并部署｜TEST/UAT/测试/预发】` 严格标题（裸 `【合并部署】` 不命中）；③ `来源分支`；④ `目标分支`；⑤ `执行动作` 且附近有 `合入`/`部署`；⑥ `发布结果`/`WOS 任务`/`TASK-` 之一，缺任一项不拦。历史备份 75 条任务回放：原 29 条非部署任务 FP=0，原 46 条部署卡片 TP=45（1 条截断残缺卡片按宁漏勿杀放过）。`excludePatterns` 每条 trim 后至少 12 个字符，过短明确报错；文档与面板提示建议写多特征正则（多个 AND 特征组合，例如 `特征A[\s\S]{0,150}特征B[\s\S]{0,150}特征C`），避免单个短词误伤。
- **拦截记录完整快照与补投**：`filtered.v1` 条目保留原字段并新增 `pattern`（命中的自定义正则原文）、`reasonCode`（`deploy-broadcast` / `exclude-pattern`）、`eventSnapshot`（完整原始 event 深拷贝，`content` 超 20,000 字截断并标记 `truncated: true`）、`replayedAt`、`replayError`，`preview` 展示长度提升到 200 字；仍最多保留最近 50 条，仅在新增拦截或补投状态变化时串行持久化，不影响主 state 读写。存量旧记录在 `bridge.listFiltered` 中正常展示并标记 `canReplay: false`；截断快照同样不可补投，绝不使用 preview 冒充全文。
- **`bridge.replayFiltered`**：入参 `{ messageIds?: string[], all?: boolean, force?: boolean }`，返回 `{ results, okCount, failCount }`。默认跳过已补投记录（`{ ok: true, skipped: true, message: '此前已补投' }`），`force: true` 才重投；规则不存在/停用/触发不匹配/队列或存储失败均记录 `replayError` 且不标记 `replayedAt`；有效记录绕过 `evaluateRuleFilter`（保留 AI 标记、本人自发消息等安全检查），复用统一单事件投递函数按规则当前配置（含最新 `targetChatId`）投递，成功后写入 `replayedAt` 并持久化。
- **面板与 `watch.py`**：规则页「已本地拦截」提供最简单的单条补投与「补投全部未补投」按钮，展示成功/失败条数及失败原因，已补投记录显示时间且不重复投递。`watch.py` 新增 `replay <messageId>...` / `replay --all`（支持 `--force`）输出格式化 JSON；`watch.py filtered` 透传 `canReplay`/`replayedAt` 状态；新增 `watch.py exclude add/remove <ruleId> <pattern>` 安全增删规则 `excludePatterns`（读取当前规则、去重追加或移除，仅通过 `bridge.upsertRule` 局部更新该字段，不动 `targetChatId`/`allowedSenders`/`prefix`/`expiresAt` 等其他字段，校验失败原样报错且不改规则），并在 `dingtalk-watch/SKILL.md` 写入 Agent 自助补注册固定模板噪音排除项的指引（3~5 个固定结构特征组合成多特征正则，宁不拦勿误伤）。

## 9. v0.2.0-custom.4 增补

- **部署播报过滤进一步收紧为逐项 AND（缺一即放行）**：A 类「部署完成卡片」必须同时满足：① 开头 120 字符内 `消息id：` 卡片头；② 严格 `【...】TEST/UAT/测试/预发 部署完成` 标题（后接换行/字段分隔）；③ `项目` 字段标签（`**项目**：` 或 `项目：`）；④ `环境` 字段标签；⑤ `完成时间` 或 `发布单元` 字段标签。B 类「合并部署卡片」必须同时满足：① `消息id：` 卡片头；② 严格 `【合并部署｜TEST/UAT/测试/预发】` 标题；③ `来源分支`（或 `来源分支/版本`）字段标签；④ `目标分支` 字段标签；⑤ `执行动作` 字段标签；⑥ `发布结果` 字段标签或 `WOS 任务`/`TASK-`。去掉 B 类「至少 2 个字段」计数与 `执行动作` 附近 `合入/部署` 的附加判断，缺任一特征都不拦截；截断残缺卡片按宁漏勿杀放过。历史备份 75 条回放仍为 TP=45/46、FP=0/29。
- **Agent 自助排除项 CLI**：`watch.py exclude add/remove <ruleId> '<pattern>'` 读取当前规则完整字段，仅去重追加或精确移除 `excludePatterns` 后通过 `bridge.upsertRule` 原子保存（带完整 rule 对象，其他字段原样传回，绝不直接改 `storage.json` 或 disable 插件），校验失败原样报错退出非零；输出 `{ ok, action, ruleId, excludePatterns }`。
