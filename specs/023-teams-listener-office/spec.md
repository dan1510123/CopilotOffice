# Spec 023 — Teams Listener Office

> Historical design: this spec predates channel-wide listening. For current behavior, architecture, setup, and limitations, see [Teams Listener Office](../../docs/teams-listener-office.md).

## Summary

A **listener office** is a Teams-addressable team of persistent agents. Each active agent is
bound to a **pre-defined Teams thread** (different agents may use different threads in the same
office) and responds to channel/thread messages **gated by tracked keywords**. An agent cannot be
brought online until a thread has been defined for it.

This extends spec 011 (Teams Remote Agents). Spec 011 auto-creates a fresh thread per agent at
register time and routes purely by `(channelId, threadRootId)`; root/channel messages are ignored
and there is no keyword concept.

## Locked decisions

- **Thread setup**: bind an **existing** thread only (paste a Teams message/thread deep-link). No
  auto-create in a listener office.
- **Keyword gating** (per agent): when ON, the agent responds only to messages whose text
  **token-matches** its keywords — even inside its own thread. When OFF, the agent answers **all**
  messages in its thread (spec-011 behavior). Keyword matching is **whole-word, case-insensitive**.
- **Root/channel messages**: routed by keyword. Fan out to **every** keyword-matching gated agent;
  each replies in its own thread. Non-gated agents never receive channel-level posts.
- **Enablement**: a listener agent with no defined thread cannot be enabled (`no-thread`).
- **Existing connections**: disconnect an agent before changing its listener thread, keywords, or acknowledgment setting. A retry never silently replaces an online or paused thread.
- **Pause isolation**: the top-bar Teams connection pause applies to ordinary Teams agents, not listener-office threads. The global Teams feature switch still disables the entire service.
- **Outbound channels**: configured listener-thread links authorize replies to their channels through the existing outbound allowlist, including channels different from the office default.
- **MVP scope**: **channels only**. Group chats are deferred (they are flat/threadless and would
  break the per-agent-thread invariant; they also need a different Graph send endpoint and link
  parser). See the session plan for the feasibility analysis.

## Pending-interaction invariant

The keyword gate for a bound thread is applied **after** the ask_user / approval / plan resolvers,
so an in-thread answer (which need not contain a keyword) is never dropped. Root messages can never
be answers to a pending interaction, so the fan-out path is safe to gate at the filter.

## Key modules

- `electron/teams/keywordMatch.ts` — token match + keyword normalization/collisions (pure).
- `electron/teams/threadLink.ts` — parse a Teams message/thread deep-link → `ThreadCoords`.
- `electron/teams/channelResolver.ts` — `matchingKeywordBindings()` for fan-out.
- `electron/teams/messageFilter.ts` — root-message keyword routing (replaces the root-message drop).
- `electron/teams/teamsService.ts` — `register()` binds an existing thread + seeds keyword config;
  `handleInbound()` fan-out + bound-thread keyword gate via `dispatchPrompt()`.
- Renderer (`OfficeConfig.teamsAgents`, per-agent thread/keyword config UI, enable gating) —
  see the implementation plan.

## Tests

- `tests/unit/teams/keywordMatch.test.ts`, `tests/unit/teams/threadLink.test.ts`
- `tests/unit/teams/channelResolver.test.ts` (matchingKeywordBindings)
- `tests/unit/teams/messageFilter.test.ts` (root fan-out)
- `tests/integration/teams/teams-listener-office.test.ts` (bind existing thread, no-thread error,
  fan-out, keyword gate, pending-answer bypass, gating-off behavior)
