---
kind: upgrade-guide
description: "带请求 ID 的委派日志需要支持子请求工作事件的读取器。"
---

# 子代理请求回执

[English](guide.md) | 中文

## 变更

CLI 现在记录每个带请求 ID 的父请求交付给子代理的具体输入。旧读取器遇到必读事件 `subagent/request-work` 时会拒绝读取该会话。子代理有结果未知的工具调用时，父请求现在返回 `TOOL_OUTCOME_UNKNOWN` 并以退出码 1 结束。参阅[会话持久化记录](../../../persistence-changes/2026-12-04-subagent-request-work.zh.md)。

## 迁移

1. 让 bot CLI、headless CLI 和 Web host 都使用支持新事件的构建，再共享同一个会话存储。
2. 重试时保留 Session ID 和请求 ID，确认成功的回执返回该请求完成后的回答。
3. 遇到 `TOOL_OUTCOME_UNKNOWN` 时，先核实外部操作的结果，再提交新请求。
