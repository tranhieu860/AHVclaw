---
kind: upgrade-guide
description: "Keyed delegation records require a reader that understands child request work."
---

# Keyed child receipts

English | [中文](guide.zh.md)

## Change

The CLI now records the child input that each keyed parent request delivered. An earlier reader refuses a Session that contains the required `subagent/request-work` event. A keyed parent request with an unresolved child tool call now returns `TOOL_OUTCOME_UNKNOWN` and exits 1. See the [Session persistence record](../../../persistence-changes/2026-12-04-subagent-request-work.md).

## Migration

1. Keep the bot CLI, headless CLI and Web host on a build that supports the new event before sharing the same Session store.
2. Keep the Session ID and request ID on a retry. Confirm a successful replay returns the settled answer for that request.
3. When a request reports `TOOL_OUTCOME_UNKNOWN`, verify the external effect before submitting a fresh request.
