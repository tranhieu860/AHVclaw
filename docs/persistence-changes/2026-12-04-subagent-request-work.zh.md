---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-04-subagent-request-work

[English](2026-12-04-subagent-request-work.md) | 中文

## 概述

将父调用方的委派任务与子代理接受的具体收件箱消息关联，并记录导致任务结果无法确认的中断。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-04-subagent-request-work
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-11-24-todo-reminder-source"
    after: "9150e200883bfe8044b0b307bd746bc8055e47f67500e9609a009b3c7e46ba2e"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-11-24-todo-reminder-source"
    after: "230fd025f78ad4a3496a23091da47c7f720be8df3705d6057e179cec85f00fe6"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-11-24-todo-reminder-source"
    after: "f1313176422161874fb42dcaadf501743a75f11c64791d31be1b831af0ac8e51"
    decision: same-version
  - root: "event:subagent/request-work"
    previous: null
    after: "50445f64a3120217900a4890ccba7f7127f468da1a554884983285775be4569b"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-11-24-todo-reminder-source"
    after: "3ae020299cfd537aeeacd42c39b2973d4114c053079066ac19a1beb38c7c7cb5"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

本版本的 V4 读取器仍能读取旧通知，并按子会话 ID 识别归属明确的旧交付。可选的消息来源字段描述交付及回复。新增的必读事件使旧读取器在运行之前拒绝载有相关记录的日志。未写入该事件的会话保持原有格式和语义。

<a id="verification"></a>
## 验证

本地 bot 与 headless 恢复夹具对比 b34b59df 和本变更，覆盖同一子会话的多次交付、工具调用中断、成功回执重放及归属明确的旧回执。

<a id="dev-note"></a>
## 开发备注

无。
