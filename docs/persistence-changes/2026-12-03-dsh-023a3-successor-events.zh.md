---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-03-dsh-023a3-successor-events

[English](2026-12-03-dsh-023a3-successor-events.md) | 中文

## 概述

接纳 dsh 0.2.3-alpha.3 写入的 V4 工作区根目录、团队模式、操作卡片事件和侧边会话来源。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-03-dsh-023a3-successor-events
baseline: false
changes:
  - root: "JsonlHeaderLine"
    previous: "2026-09-11-initial"
    after: "80182de7c81ace88aba710f01dd7c66e10412a5e42645fe11d647c8eb237f3b2"
    decision: same-version
  - root: "SessionHeader"
    previous: "2026-09-16-session-format-v4"
    after: "5bd0c9671b79261f42e5a47a308f7e5c7e15926a80e4a6e137a8bc66e70db09c"
    decision: same-version
  - root: "event:action-cards/decision"
    previous: null
    after: "492fa1aa4c50b0476e236570fe9865de7959d2a4eeffc044ec47dcedf02909ec"
    decision: same-version
  - root: "event:team/mode"
    previous: null
    after: "920d87e22b7409bcc7224f8b1dc7f5101c33574c75627c65baab12b85cc96e75"
    decision: same-version
  - root: "event:workspace-root/change"
    previous: null
    after: "025f11632cd02aaecc23a46c3b5bf43b9009d88293ed9b35ccbc1139d73334dc"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

已有 V4 日志保留原来的事件与头部语义。回退时，桥接版本保留新事件，并将工作区根目录的变化应用为当前工作目录。V2 编解码器保持冻结，侧边会话来源在其外部保留。读取器接受带有本地与外部子代理名称的原生 `subagent/catalog` 第 3 版，将名称保留在日志与投影检查点中，并继续提供 rc.3 的目录字段。未加桥接的 rc.3 仍会拒绝这些新必需记录。

<a id="verification"></a>
## 验证

successor-023a3-admission Vitest 覆盖主会话和侧边会话。测试打开带有命名目录记录的日志，在新事件后追加，并确认已有字节保持原样。子代理目录测试还验证了检查点往返和 rc.3 的视图。

<a id="dev-note"></a>
## 开发备注

无。
