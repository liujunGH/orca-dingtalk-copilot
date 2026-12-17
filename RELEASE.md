# 发布指南

先跑本地模拟自测，再完成真实专用群消息往返测试；离线测试和模拟自测不能写成真实钉钉联调成功。新版还需要分别验证：指定群聊、全部群聊、指定发送人、全部单聊、@我的消息，以及连续对话、每次独立、自动回复、运行中保存重启和待确认解除。

`src/flow.test.ts` 当前覆盖：显式范围与共享监听、全部群/指定发送人范围、自动发现、本地模拟独立会话且不发送、审核与自动引用回复、会话重置和运行中热保存重启。`src/worker.test.ts` 覆盖并发/串行调度、待确认解除、历史分页与旧配置迁移；`src/features.test.ts` 覆盖重连、取消/重试/打开会话、自动回复保护与诊断日志；`src/copilot-v011.test.ts` 覆盖多条消息前向回溯聚合、自动下载截图、忙碌会话自动隔离、人工插话转审核、`--limit 100` 截断兜底、同步结果与重试先读历史、自动收到表情、重复重发去重及回溯诊断清理；`test/panel-model.test.mjs` 覆盖面板模型逻辑。模拟模式即使规则为自动回复也只能停在草稿。

## 公开前检查清单

- 运行全部检查：`npm test`、`orca plugin test .`、`orca plugin check . --json`、`orca plugin validate . --json`。
- 确认源码、测试、文档、截图没有真实姓名、公司名、账号 `corpId:userId`、群/会话 ID、本机路径、token 或聊天内容。
- 确认 `LICENSE`、`orca-plugin.json`、`package.json` 的名称、版本、描述一致；清单不预填 `publisher`。
- 重写 Git 历史和作者信息：旧历史含个人提交邮箱与已删除的测试姓名。推荐用当前干净工作区创建一个无父提交的初始提交，作者使用 GitHub noreply 邮箱；推送后删除旧的远端分支（如 `fix/panel-layout-polish`）。若要求旧提交彻底不可访问，建议新建公开仓库推这一条干净提交，把旧私人仓库保持私有并归档。
- 在 GitHub 将仓库设为 Public，填写描述与 topic（如 `orca-plugin`、`orca`、`dingtalk`、`dws`），确认默认分支为 `main` 且没有多余分支/tag。
- 公开发布后再创建并推送与清单版本一致的 tag（如 `v0.1.1`）；在此之前不要提前打 tag。

## 社区目录

把本目录内容放独立公开 GitHub 仓库根目录，含 `orca-plugin.json`、`src`、`test`、说明及许可证。不上传 `.orca`、`node_modules`、账号/消息/日志。社区插件须免费、无遥测，不冒充他人或其他组织；清单不要预填 `publisher`，发布身份由公开仓库所有者确定。

更新清单及 `package.json` 版本后运行：

```sh
npm test
orca plugin test .
orca plugin check . --json
orca plugin validate . --json
```

作者审核、提交代码、创建匹配版本 tag（如 `v0.1.0`）并推送，仓库添加 `orca-plugin` topic。社区目录自动发现，是否列出及时间以官方结果为准。

官方流程：https://github.com/stablyai/orca/blob/main/docs/site/content/docs/plugins/publish.mdx

## 自建目录

提交后运行 `orca plugin release-entry .`，用真实输出创建 `orca-catalog.json`；不能伪造 commit/contentHash。身份为 `仓库所有者.dingtalk-personal-copilot`，清单不预填 `publisher`。验证目录后分享 Git URL。

## 卸载

先面板停止，再执行 `orca plugin dev unload .`，或从设置的 Development folders 移除。不自动清空用户历史和映射。

## 当前验证边界

本地测试与规范检查通过，不等于真实钉钉账号联调通过。新监听范围的真实订阅事件、群成员读取、桌面通知点击行为，以及另一个钉钉账号的真实消息往返，仍需在专用测试群/单聊中逐项确认后再上传插件库。
