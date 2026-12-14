# Teams Listener Office

A Teams listener office connects its agents' existing Copilot sessions to Teams channels. Each agent has its own existing thread or channel target and optional keywords. Messages that match its routing rules become prompts to that agent; replies are posted to Teams. This builds on the Teams Remote Agents service rather than creating a separate Teams connection per office.

## Setup

1. Install the Azure CLI, sign in with `az login` using an account that can access the target channel, and enable the global Teams Remote feature in Settings. The Teams service must be running; the office listener setting does not replace the global feature switch.
2. In **Office Settings**, select **Teams listener office** and open **Configure Listeners**. For each agent, paste a Teams channel message link (`/l/message/...`) to bind its existing thread, or a channel link (`/l/channel/...`) to listen across that channel. Different agents in the same office can use different links, including links in different channels.
3. Optionally enter comma-separated keywords, enable **gate**, and add an **Initial thread prompt** (prepended once to the first message of each newly triggered channel thread). Select **no ack** to suppress that agent's `ack` message, and **no init** to suppress the initial and reconnect announcements. Use **Reset** on an individual row or **Reset All** in the footer to clear saved listener fields before saving.
4. Bring each configured agent online with **Teams Listen**. An agent needs a valid target link before it can connect. The service uses a ready session or attempts to bring its persisted Copilot session online. **Teams Listening**, the channel/thread connection indicator, and the headset and headphones-pip tile decoration identify a connected listener. In the listener office dashboard, **Reset** (per agent) and **Reset All** disconnect Teams, clear saved listener config, and reset live sessions back to inactive; clicking **Close Session** or **New Session** on a listening agent also disconnects Teams and clears its listener config.

The global acknowledgment setting must also be enabled for an agent to post `ack`. Channel-wide listeners always register without creating a thread or posting an initial channel announcement, regardless of **no init**. Disconnect an agent before changing its target, keywords, gate, or acknowledgment/init settings; a retry will not silently replace an existing online or paused binding.

## Routing behavior

| Target | Gate | Messages accepted | Reply destination |
| --- | --- | --- | --- |
| Existing thread | Off | Messages in the bound thread. | The bound thread. |
| Existing thread | On | Matching messages in the bound thread and matching channel root posts. | The bound thread, including for a matching root post. |
| Whole channel | Off | Channel root posts only. Replies in existing threads are ignored. | The incoming root post's thread. |
| Whole channel | On | Matching channel root posts only. Replies in existing threads are ignored. | The incoming root post's thread. |

For a channel-wide listener, only new channel root posts trigger dispatch; replies in foreign or existing channel threads do not create new channel-listener prompts. When a qualifying root post arrives, the channel listener selects the next available **inactive** agent in the same office (round-robin via `AgentLifecycle` with `requireInactive: true`, seating reserve agents as needed), starts its session, and binds it to the triggering root post as its dedicated thread while inheriting the channel listener's settings (channel, keyword gate, keywords, `no ack`, `no init`, mention overrides). If an **Initial thread prompt** is configured on the channel listener, it is prepended once to that first root-post prompt and not repeated on follow-up replies. Spawned thread-bound agents enforce their inherited keyword gate inside their dedicated thread without receiving future channel root-post fan-out. If no inactive agent is available in the office, the listener replies `No agents available at this time.` in the triggering post's thread without enqueuing work. An existing thread already bound to an online agent is routed to its owner instead of a channel-wide listener. Previously known but inactive threads use the existing orphaned-thread behavior rather than foreign-thread fan-out.

Automatically assigned thread listeners also appear in **Configure Listeners**, with their assigned thread link and inherited keywords, gate, acknowledgment, and announcement settings. These settings are saved to the assigned agent's office and recovered from live bindings after reconnecting. Saving or re-enabling an assigned thread preserves its thread-only routing; it does not become another channel-wide keyword listener.

Matching is case-insensitive and uses Unicode-aware whole-word boundaries: `deploy` matches `Deploy!` but not `redeployment`. Multi-word phrases match contiguous words separated by whitespace. Any configured keyword can match; a gated agent with no keywords matches no ordinary prompts. Multiple matching agents can receive the same message, and each has a separate per-agent FIFO queue and Copilot session. An allow-listed slash command is intercepted by the Teams control plane rather than submitted as a model prompt; unknown slash commands pass through as prompts.

For a pending `ask_user`, structured elicitation, plan decision, or permission approval, an answer in the interaction's thread is routed to the pending resolver before keyword gating. A channel-wide listener associates that interaction with the thread of the active turn. Channel root posts are new prompts, not answers.

## Architecture

1. **Configuration and controls:** `src/main.ts` and `src/ui/OfficeListenerOverlay.ts` edit the office's `teamsListener` flag and per-agent `teamsAgents` configuration. `src/office/officePersistence.ts` persists office configuration, and `src/office/teamsListenerConfig.ts` supplies listener settings when an agent is registered. Dashboard and terminal controls show the listener-specific state.
2. **Registration:** `electron/teams/teamsService.ts` validates the link using `threadLink.ts` or `channelLink.ts`, ensures the agent session is available, and registers a binding. Thread listeners bind an existing root; channel listeners have no fixed root. Bindings and connection state use the existing Teams service lifecycle and reconnect mechanisms.
3. **Receive and filter:** The shared Teams receive transport uses `trouterClient.ts`, with `chatsvcClient.ts` as a polling fallback. `messageFilter.ts` deduplicates messages and filters self-posts, bot senders, stale messages, inactive channels, and some prompt-injection patterns. `channelResolver.ts` classifies threads and finds matching listeners.
4. **Dispatch and reply:** `teamsService.ts` handles slash commands and pending interactions, then `dispatchQueue.ts` serializes prompts per office and agent. `sessionGateway.ts` bridges the prompt and agent events to the terminal session. Replies go through `graphClient.ts`, with the originating thread retained per dispatch for channel listeners. Outbound messages use the existing self-loop guards.

## Current limitations and operational considerations

- **Channels, not Teams chats:** Links must identify a supported Teams channel or a message in one; one-to-one and group chats are not listener targets. Each agent currently has one configured target link, not a list of targets.
- **Not all traffic is routed:** Only online bindings in active channels are considered. The receive filter drops duplicate, app-originated, bot/app-authored, and messages older than five minutes when they have a parseable compose time. Known inactive threads and explicitly bound threads take precedence over channel-wide fan-out.
- **No durable prompt queue:** Queues are in memory and queued work is cleared when an agent goes offline. Reconnection is attempted through the existing lifecycle, but messages missed while unavailable or queued during shutdown are not guaranteed to be replayed.
- **Shared session context:** All matching senders for an agent share that agent's persistent conversation and working directory. Fan-out can result in multiple responses to one post, and channel-wide listening with the gate off can generate substantial traffic.
- **No ambient mirroring for channel-wide listeners:** Unlike a fixed-thread listener, a channel-wide listener has no fixed destination for locally initiated terminal turns, so those ambient turns are not mirrored into an arbitrary channel thread.
- **Trust and permissions matter:** The signed-in account needs access to the channel and permission to post replies. People who can send qualifying messages can drive the agent and invoke supported commands; keywords are routing filters, not authorization. The simple prompt-injection patterns are defense in depth, not a complete security boundary. Restrict channel membership and agent capabilities accordingly.
- **Pause behavior differs:** The top-bar pause for ordinary Teams agent connections does not pause listener-office agents. Take each listener offline or disable the global Teams feature when listening must stop.

The original [Spec 023](../specs/023-teams-listener-office/spec.md) records the initial thread-only design; this document describes the later channel-wide implementation as well.
