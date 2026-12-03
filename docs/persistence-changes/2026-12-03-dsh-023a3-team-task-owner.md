---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-03-dsh-023a3-team-task-owner

English | [中文](2026-12-03-dsh-023a3-team-task-owner.zh.md)

## Summary

Reads the optional task owner name in V4 Team task journals and checkpoints written by dsh 0.2.3-alpha.3.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-03-dsh-023a3-team-task-owner
baseline: false
changes:
  - root: "event:team/task"
    previous: "2026-09-11-initial"
    after: "bca0f9cb63d8620b6954bb045b07bb07cb557513a7f0e2e177f5e87f704e7ba7"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

Older task records retain their owner identity and existing view. The optional display name accompanies an owner id and is cleared with the owner when a task is unassigned or reassigned. Authorization continues to use the durable owner id. The bridge and alpha.3 can read each other's task checkpoints.

<a id="verification"></a>
## Verification

The Agent Teams projection test opens a successor task, round-trips its checkpoint, and reads the stored name from the rc.3 task view. Existing team tests cover authorization and task mutation.

<a id="dev-note"></a>
## Dev Note

None.
