---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-04-subagent-request-work

English | [中文](2026-12-04-subagent-request-work.zh.md)

## Summary

Correlates a keyed parent's child work with the accepted child inbox message, and records interruptions that prevent confirming that work.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

V4 readers on this revision still interpret legacy child notices and recognize unambiguous legacy deliveries by Session id. The optional message source fields describe admissions and replies. The new required event makes older readers refuse logs with keyed delegation records before execution. Sessions whose writers never add the event retain their original format and meaning.

<a id="verification"></a>
## Verification

The local bot and headless recovery fixture compares b34b59df with this change. It checks reused child Sessions, interrupted child tools, repeated successful requests, and older unambiguous receipts.

<a id="dev-note"></a>
## Dev Note

None.
