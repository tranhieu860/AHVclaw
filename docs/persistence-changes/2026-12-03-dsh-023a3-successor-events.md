---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-03-dsh-023a3-successor-events

English | [中文](2026-12-03-dsh-023a3-successor-events.zh.md)

## Summary

Admits the V4 Workspace-root, Team mode, and action card events and the side-conversation origin written by dsh 0.2.3-alpha.3.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

Existing V4 logs keep their original events and header semantics. On rollback the bridge retains newer rows and applies a Workspace-root change to the working directory. Side origin is preserved around the frozen V2 codec. The reader accepts native `subagent/catalog` version 3 for named local and external children. It preserves those names in the journal and projection checkpoints and serves the existing rc.3 catalog fields. An unbridged rc.3 still refuses these new required records.

<a id="verification"></a>
## Verification

The successor-023a3-admission Vitest file covers top-level and side conversations. It opens each log with named catalog records, appends after the new events, and checks that every existing byte is preserved. The subagent catalog test checks a checkpoint round trip and its rc.3 view.

<a id="dev-note"></a>
## Dev Note

None.
