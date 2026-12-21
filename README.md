# @devicai/ui

React component library for integrating Devic AI assistants into your application.

## Features

- **ChatDrawer** - A ready-to-use chat drawer component
- **AICommandBar** - A spotlight-style command bar for quick AI interactions
- **AIGenerationButton** - A button for triggering AI generation with modal, tooltip, or direct modes
- **Tenant sessions** - Short-lived signed tokens, so the page never carries an API key
- **useDevicChat** - Hook for building custom chat UIs
- **Model Interface Protocol** - Support for client-side tool execution
- **Message queue** - Write while the assistant is still answering, on assistants that allow it
- **Message Feedback** - Built-in thumbs up/down feedback with comments
- **Translations** - A `text: translation` dictionary for every text the library renders
- **CSS Variables** - Easy theming with CSS custom properties
- **TypeScript** - Full type definitions included
- **React 17+** - Compatible with React 17 and above
- **Minimal Dependencies** - Only React as a peer dependency

## Installation

```bash
npm install @devicai/ui
# or
yarn add @devicai/ui
# or
pnpm add @devicai/ui
```

## Quick Start

### Using ChatDrawer (Simplest)

```tsx
import { DevicProvider, ChatDrawer } from '@devicai/ui';
import '@devicai/ui/styles.css';

function App() {
  return (
    <DevicProvider apiKey="your-api-key">
      <ChatDrawer
        assistantId="my-assistant"
        options={{
          position: 'right',
          welcomeMessage: 'Hello! How can I help you?',
          suggestedMessages: ['Help me with...', 'Tell me about...'],
        }}
      />
    </DevicProvider>
  );
}
```

### Using the Hook (Custom UI)

```tsx
import { DevicProvider, useDevicChat } from '@devicai/ui';

function CustomChat() {
  const { messages, isLoading, sendMessage } = useDevicChat({
    assistantId: 'my-assistant',
  });

  return (
    <div>
      {messages.map((msg) => (
        <div key={msg.uid}>
          <strong>{msg.role}:</strong> {msg.content.message}
        </div>
      ))}
      {isLoading && <div>Thinking...</div>}
      <button onClick={() => sendMessage('Hello!')}>Send</button>
    </div>
  );
}

function App() {
  return (
    <DevicProvider apiKey="your-api-key">
      <CustomChat />
    </DevicProvider>
  );
}
```

## Components

### DevicProvider

Context provider for global configuration.

```tsx
<DevicProvider
  apiKey="devic-xxx"           // Optional when getTenantSession is supplied
  baseUrl="https://api.devic.ai"
  tenantId="tenant-123"        // Optional global tenant
  tenantMetadata={{ ... }}     // Optional global metadata
  pollingInterval={1000}       // How often a conversation in progress is polled
  streaming={false}            // Follow conversations over SSE instead of polling (opt-in)
  translations={{ ... }}       // Optional `English text -> your text` dictionary
>
  <App />
</DevicProvider>
```

One of `apiKey` and `getTenantSession` has to be there. A page using sessions
has no reason to carry a key, and should not: see below.

#### Polling cadence

While a conversation is in progress the widgets ask the API for what has been
produced so far, once per second by default. `pollingInterval` (ms) sets that
cadence for everything below the provider — the drawer, the command bar, the
generation button, the element wrapper and the handoff widget:

```tsx
<DevicProvider apiKey="devic-xxx" pollingInterval={3000}>
  <App />
</DevicProvider>
```

The default answers as fast as the API produces tokens. Raise it when the cost
of the requests matters more than the latency of the answer — a dashboard with
several widgets mounted, a page left open all day, a mobile client on a metered
connection. Every component accepts its own `pollingInterval` to override the
provider's:

```tsx
// The whole page is calm, this one drawer is not.
<DevicProvider apiKey="devic-xxx" pollingInterval={5000}>
  <ChatDrawer assistantId="support" pollingInterval={1000} />
</DevicProvider>
```

Values below 250 ms are clamped — below that the widget floods the API instead
of answering sooner. The handoff widget keeps its own 5 s polling fallback
when nothing is configured.

#### Streaming instead of polling

Opt in with `streaming` and a conversation in progress is followed over a
server-sent event stream instead: the assistant's reply appears as it is
produced, and the poll only runs while the stream is down. It is off by
default for now and will become the default once it has been exercised in the
field; a component can still refuse it with `streaming={false}`.

```tsx
<DevicProvider apiKey="devic-xxx" streaming>
  <ChatDrawer assistantId="support" />
  <AICommandBar assistantId="support" streaming={false} />
</DevicProvider>
```

The stream is `GET /api/v1/assistants/:id/chats/:chatUid/stream`, served by the
same API with the same credential as the poll. Against an API that does not
serve it the widgets notice and keep polling, so turning it on is safe before
the API you talk to has caught up. With streaming enabled, handoff widgets also
follow each agent thread over `GET /api/v1/agents/threads/:threadId/stream` and
retain their 5 s poll only as fallback.

Since 0.60.0 the library asks for `?partial=1`: while only the reply being
written changes, the API sends just the text appended since the last frame
instead of the whole conversation, which keeps a streamed turn lighter on the
wire than polling it. An API that predates the option ignores it and sends
full snapshots, as before.

#### Texts in another language

`translations` replaces the texts the library renders itself, keyed by the
English text — `{ 'New chat': 'Nueva conversación' }`. See
[Translations](#translations).

#### Tenant sessions — proving who the end user is

With an API key alone, the tenant is whatever the page says it is. The key sits
in your bundle where anyone can read it, so anyone can say they are any of your
customers, and read that customer's conversations.

`getTenantSession` replaces that claim with a fact. Your backend — the only
place that knows who is logged in — mints the session, and the widget renews it
on its own before it expires:

```tsx
<DevicProvider
  getTenantSession={async () => {
    const r = await fetch('/api/devic-session', { credentials: 'include' });
    return r.json();                   // { token, expiresAt }
  }}
  onSessionExpired={() => location.reload()}
>
  <App />
</DevicProvider>
```

`getTenantSession` may return the token as a bare string or as
`{ token, expiresAt }` / `{ token, expiresIn }`. With none of the three, the
expiry is read out of the token itself, so a bare string works.

On your server, with a **server-side** API key (not the one in your bundle).
With [`@devicai/sdk`](https://www.npmjs.com/package/@devicai/sdk):

```ts
import { Devic } from '@devicai/sdk';

const devic = new Devic({ apiKey: process.env.DEVIC_API_KEY });

app.post('/api/devic-session', requireLogin, async (req, res) => {
  // From YOUR session, never from the request body.
  res.json(await devic.auth(req.user.organisationId, req.user.id).session());
});
```

Or over HTTP, with no dependency:

```ts
app.post('/api/devic-session', requireLogin, async (req, res) => {
  const r = await fetch('https://api.devic.ai/api/v1/tenant-sessions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.DEVIC_API_KEY}`,
      'Content-Type': 'application/json',
    },
    // From YOUR session, never from the request body.
    body: JSON.stringify({
      tenantId: req.user.organisationId,
      subtenantId: req.user.id,
      ttlSeconds: 3600,                // default; up to 12 h
    }),
  });
  res.json(await r.json());
});
```

A session is confined to what an end user does — chatting, their own
conversations, attachments, their own limits, their own connected apps — and
dies with the API key that minted it. It cannot create assistants, read your
costs or reach another tenant, whatever the page asks for.

**Without a renewal endpoint.** You do not have to expose one. Mint the session
inside your own login, give it `ttlSeconds` matching your session, and hand it
to the page:

```tsx
<DevicProvider
  getTenantSession={async () => readCookie('devic_session')}
  onSessionExpired={() => location.assign('/login')}
>
```

Simpler, and the trade is only the window if a token is stolen — the same one
your own session cookie already accepts. What matters is untouched: a stolen
session still cannot act as another tenant or reach beyond an end user. The
cookie has to be readable by JavaScript, so it is exposed to XSS; injecting the
token into the page at render time carries the same risk without sending it on
every request to your own domain.

Do set `onSessionExpired` in this mode. There is nothing to renew from, so
without it the widget just stops answering — at the exact moment the user's own
login has expired too.

**Making the sessions compulsory.** Everything above is still only a
convention until the key that mints them is unable to do anything else. In the
Devic console, an API key has an identity mode:

| Mode | What the key can do |
| --- | --- |
| `open` (default) | Anything it is allowed, declaring whichever tenant it likes beside itself. |
| `signed` | Mint tenant sessions, and nothing else. Every other `/api/v1` call with the key alone answers `401`. |

A `signed` key belongs on **your server** — it is the one in the snippet above.
It is not the key that used to go in your bundle; with sessions, the bundle
carries no key at all. The console reflects that: choosing `signed` narrows the
key to `/api/v1/tenant-sessions` and drops allowed domains, because there is no
browser origin to check.

A session cannot mint another session, so nothing that reaches the page can
widen itself back.

If you already ship an `open` key in a bundle, switching *that* key to `signed`
takes the page down. Mint a second key for the server, move the page to
`getTenantSession`, and only then revoke the old one.

You can also require sessions per assistant: an assistant with
`identityMode: 'signed'` refuses unsigned callers outright for connected apps.

#### One session for the whole tree

Every component builds its own API client, so a tree with a drawer, a command
bar and a modal would ask your backend for three tokens on load. `DevicProvider`
already shares one between everything below it — you get this for free.

Outside a provider, or when your own code needs the same token the widgets are
using, `createSharedSession` wraps your minting function with the same
behaviour: one in-flight request, reused until it is close to expiry, and
re-fetched when a client passes `force` after the API refused the token it just
used.

```tsx
import { createSharedSession, DevicApiClient } from '@devicai/ui';

const session = createSharedSession(() =>
  fetch('/api/devic-session', { credentials: 'include' }).then((r) => r.json())
);

const client = new DevicApiClient({
  baseUrl: 'https://api.devic.ai',
  getTenantSession: session,          // no apiKey
  onSessionExpired: () => location.assign('/login'),
});
```

### ChatDrawer

A complete chat drawer component.

```tsx
<ChatDrawer
  assistantId="my-assistant"
  chatUid="optional-existing-chat"
  options={{
    position: 'right',           // 'left' | 'right'
    width: 400,
    defaultOpen: false,
    color: '#1890ff',            // Primary color
    welcomeMessage: 'Hello!',
    suggestedMessages: ['Help me...'],
    enableFileUploads: true,
    allowedFileTypes: { images: true, documents: true }, // also spreadsheets
    additionalFileTypes: ['.dwg', 'application/zip'], // extra extensions / MIME types
    inputPlaceholder: 'Type a message...',
    title: 'Chat Assistant',
    showAvatar: true,           // Assistant's face next to the title
    avatarUrl: '/alexandria.png', // ...this one instead of the assistant's own
    showToolTimeline: true,
    showSubagentActivity: true, // Compact, closable async-subagent tray above the prompt
    pauseWidgetRenderer: ({ pausedUntil, pausedReason, resumeNow, isResuming }) => (
      <MyPauseNotice
        deadline={pausedUntil}
        reason={pausedReason}
        busy={isResuming}
        onResume={() => void resumeNow()}
      />
    ),
  }}
  enabledTools={['tool1', 'tool2']}
  modelInterfaceTools={[
    {
      toolName: 'get_user_location',
      schema: {
        type: 'function',
        function: {
          name: 'get_user_location',
          description: 'Get user current location',
          parameters: { type: 'object', properties: {} }
        }
      },
      callback: async () => {
        const pos = await getCurrentPosition();
        return { lat: pos.coords.latitude, lng: pos.coords.longitude };
      }
    }
  ]}
  tenantId="specific-tenant"     // Override provider
  tenantMetadata={{ userId: '123' }}
  apiKey="override-key"          // Override provider
  pollingInterval={1000}         // Override provider (ms, min 250)
  streaming={false}              // Override provider (SSE instead of polling)

  // Callbacks
  onMessageSent={(message) => {}}
  onMessageReceived={(message) => {}}
  onToolCall={(toolName, params) => {}}
  onError={(error) => {}}
  onChatCreated={(chatUid) => {}}
  onOpen={() => {}}
  onClose={() => {}}

  // Controlled mode
  isOpen={true}
/>
```

#### Custom tool approval widget

Backend tools configured to require explicit approval render the built-in
`ToolApprovalCard` before they execute. Replace that complete surface with
`options.toolApprovalRenderer`. The renderer receives the pending batch and the
resolution action; calling `onResolve` submits one decision for every pending
tool call and resumes the conversation.

```tsx
import type { ToolApprovalRendererProps } from '@devicai/ui';

function ApprovalDialog({ approvals, onResolve }: ToolApprovalRendererProps) {
  const decide = (approved: boolean) =>
    onResolve(
      approvals.map(({ toolCallId }) => ({ toolCallId, approved })),
    );

  return (
    <MyDialog title="Confirm assistant action">
      {approvals.map((approval) => (
        <MyToolSummary key={approval.toolCallId} approval={approval} />
      ))}
      <button onClick={() => void decide(false)}>Reject</button>
      <button onClick={() => void decide(true)}>Approve</button>
    </MyDialog>
  );
}

<ChatDrawer
  assistantId="my-assistant"
  options={{ toolApprovalRenderer: (props) => <ApprovalDialog {...props} /> }}
/>
```

The renderer is called only while approvals are pending. It may return `null`
to hide the surface. `ToolApprovalCard`, `ToolApprovalRenderer` and
`ToolApprovalRendererProps` remain exported for composing a partial override.

#### Compact async-subagent activity

Async handoffs keep a compact aggregate in the tool timeline: consecutive
launches — including a single batched `executions[]` call — become one widget,
with at most three expandable rows and an `N more` lifecycle footer. Synthetic
subagent results use the same compact grouped presentation instead of appearing
as human bubbles.

The drawer also shows a closable tray immediately above the prompt, with one
chip per parallel subagent and its queued/running/completed/failed state.
Running children sort first, followed by queued children. Closing it dismisses
the current group; launching another child makes it visible again. Set
`showSubagentActivity: false` to hide it.

The compact view reads handoff acknowledgements and synthetic results from the
parent conversation and shares lifecycle snapshots already received by the
detailed thread widgets. A terminal thread therefore updates the tray
immediately, even before its synthetic result reaches the parent. It is also
exported for custom chat layouts:

```tsx
import { SubagentActivityTray } from '@devicai/ui';

<SubagentActivityTray messages={messages} />
```

#### Long-term memory

For assistants with memory enabled, the drawer shows a collapsible
**"Recalled memories"** strip next to the message that brought long-term
memories into the conversation — including while the assistant is still
processing its first response (streamed in through the realtime poll).

```tsx
<ChatDrawer
  assistantId="my-assistant"
  options={{
    showRecalledMemories: true,          // default
    // Replace the built-in strip with your own node:
    recalledMemoriesRenderer: ({ records, isLoading }) => (
      <MyMemoryChip facts={records.flatMap((r) => r.facts ?? [])} />
    ),
    // Brain button in the header opening the CoreMemoryModal:
    showCoreMemoryButton: true,
  }}
/>
```

The recall records are also available from the hook:
`useDevicChat().recalledMemories`.

#### Context compaction

An assistant with compaction enabled folds the older part of a long
conversation into a **checkpoint** — a written summary plus the identifiers,
paths and urls preserved verbatim — and reads that instead of the messages it
replaces. The messages themselves stay in the conversation and keep being
shown; only what the assistant receives changes.

The drawer draws a cut line at the exact point where that happens, with how
many messages were folded and the token counts. While a compaction is being
written it says so: it is a model call of its own, taken between two assistant
messages, so without it the conversation just appears to have gone quiet.

**The checkpoint's contents are not shown unless you ask for them.** What is
behind the marker is not metadata about the conversation but an account *of*
it — the goal the model inferred, the decisions it recorded and why, what it
believes is still pending, and the identifiers it lifted out verbatim. That is
useful to an operator debugging an assistant and rarely something to put in
front of the customer the conversation is with, so `expandableCompaction` is
off by default and opening it is your decision.

```tsx
<ChatDrawer
  assistantId="my-assistant"
  options={{
    showCompaction: true,                // default — draw the marker
    expandableCompaction: false,         // default — but do not let it be opened
    // Replace the built-in marker with your own node. Called once per
    // checkpoint, and once more while one is in flight (checkpoint: null):
    compactionRenderer: ({ checkpoint, activity, isActive }) =>
      activity?.state === "running" ? (
        <MySpinner label="Summarizing the conversation…" />
      ) : (
        <MyDivider
          text={`${checkpoint!.compactedMessageCount} messages folded`}
          muted={!isActive}
        />
      ),
  }}
/>
```

`showCompaction: false` hides the marker altogether — but a conversation that
was compacted reads oddly without it, since the assistant will not recall
messages that are still on screen. Prefer the closed marker to no marker.

Both are also available from the hook: `useDevicChat().compactions` (the
checkpoints, oldest first) and `useDevicChat().compaction` (the one being
written right now, or `null`).

#### Turns stopped by a guardrail

An assistant with guardrails configured can have a turn stopped before it ever
reaches the model. The backend records that as a `guard_rail` message, and the
drawer draws it as a notice naming the guardrail that fired — not as a bubble,
because nobody said it.

To say it in another language, translate its texts like any other
([Translations](#translations)):

```ts
translations: {
  'Your message was stopped by the “{name}” guardrail.':
    'Tu mensaje ha sido bloqueado por el guardrail «{name}».',
  'This message was stopped by a guardrail.':
    'Este mensaje ha sido bloqueado por un guardrail.',
}
```

Supply a renderer instead when the notice needs a different shape — to drop the
guardrail's name, for example, if end users should not see it:

```tsx
<ChatDrawer
  assistantId="my-assistant"
  options={{
    guardrailRenderer: ({ payload }) => (
      <MyNotice tone="warning">
        {`No puedo ayudarte con eso (${payload?.info?.guardrail_name ?? 'guardrail'}).`}
      </MyNotice>
    ),
  }}
/>
```

`payload` is the provider result the backend recorded — `info.guardrail_name`,
`info.confidence`, `info.threshold` and `info.stage_name` (`"input"` when the
person's message was stopped, otherwise the answer was). `text` carries the
message instead when the backend sent a plain sentence. Return `null` to hide
the notice entirely, though a conversation that simply stops with no answer and
no explanation reads as a bug to the person in it.

#### Pinned messages

In a long conversation the answer worth keeping is rarely the last one. Any
user or assistant message can be pinned from the pin button in its footer (shown
on hover, and kept visible once the message is pinned), and a bar above the
conversation keeps the pinned ones at hand:

- it shows one pin at a time — the beginning of the message, with a thumbnail
  when it carries an image or an attachment;
- a segmented line on its left edge has one segment per pin, the one shown
  highlighted, so the reader can see how many there are;
- clicking it scrolls to that message, flashes it, and moves on to the previous
  pin, so clicking again walks back through all of them;
- the list button opens every pin at once, each with its own unpin;
- the pin-off button unpins the one shown. A message can also be unpinned from
  its own pin button.

Once the reader has scrolled away from the latest message — after jumping to a
pin, for instance — a floating arrow above the prompt box brings them back.

The pins are stored **on the conversation**, not in the browser: every client
that opens it sees the same ones, and they survive a reload. The feature is on
by default and needs the API key (or tenant session) to reach
`/api/v1/assistants/{id}/chats/{chatUid}/pins`.

```tsx
<ChatDrawer
  assistantId="my-assistant"
  options={{
    showPinnedMessages: true,        // default — false turns the feature off
    showScrollToBottomButton: true,  // default — the arrow back to the latest message
    // Replace the bar with your own. Pins come in conversation order, each with
    // its message, a one-line `preview` and a `thumbnail` (image or file):
    pinnedMessagesRenderer: ({ pins, scrollToMessage, unpin }) => (
      <MyPinnedStrip
        items={pins.map((p) => ({ id: p.messageUid, text: p.preview }))}
        onOpen={scrollToMessage}
        onRemove={unpin}
      />
    ),
  }}
/>
```

`PinnedMessagesBar` is exported too, to wrap the built-in bar rather than
rewrite it. A renderer that returns `null` hides the bar and keeps the pin
buttons on the messages.

From the hook: `useDevicChat().pinnedMessages` (as stored, with the server uid
of each message), `pinMessage(messageUid)` and `unpinMessage(messageUid)`. Both
apply at once and roll back if the API refuses — a conversation keeps at most
50 pinned messages. A message rendered under an optimistic uid is pinned by its
`serverUid`; messages still queued or streaming cannot be pinned yet.

#### Conversation message limit

When the API reports `stopReason: "max_chat_messages_reached"`, the drawer
shows a notice explaining that this conversation is full and a button to start
a new chat. The composer is disabled for that conversation. The notice also
appears when reopening a conversation that already reached the limit.

Translate the default notice with the same dictionary as the rest of the drawer:

```tsx
translations={{
  'Message limit reached for this chat': 'Límite de mensajes alcanzado',
  'This conversation has reached its message limit. Start a new chat to continue.':
    'Esta conversación ha alcanzado su límite. Abre otra para continuar.',
  'Start a new chat': 'Abrir nueva conversación',
}}
```

For a custom React component, use `options.messageLimitRenderer`:

```tsx
<ChatDrawer assistantId="my-assistant" options={{
  messageLimitRenderer: ({ onNewChat }) => (
    <MyLimitNotice onNewChat={onNewChat} />
  ),
}} />
```

Custom prompt boxes receive `messageLimitReached` and can use it to disable
their own composer. `useDevicChat().stopReason` exposes the reason for custom
chat interfaces.

### CoreMemoryModal

Modal showing — and letting the end user edit — the **core memory** of an
assistant for a tenant/subtenant combination: the standing entries (persona,
instructions, decisions, profile) the assistant always keeps in context
there. Use it standalone (any trigger you like) or via the drawer's
`showCoreMemoryButton` option.

```tsx
const [open, setOpen] = useState(false);

<CoreMemoryModal
  isOpen={open}
  onClose={() => setOpen(false)}
  assistantId="my-assistant"
  tenantId="acme-corp"        // falls back to the provider's
  subtenantId="user-123"      // falls back to the provider's
  editable={true}             // false for a read-only view
/>
```

Backed by the public memory API (`GET/POST/PATCH/DELETE
/api/v1/memory/assistants/:identifier/core`); the API key must allow
`/api/v1/memory/*` (included in the devic-ui key preset).

Every text of the modal can be given in the host's language with `labels`
(any subset; the rest keeps the English default), including the names of
the sections:

```tsx
<CoreMemoryModal
  isOpen={open}
  onClose={() => setOpen(false)}
  assistantId="my-assistant"
  labels={{
    title: "Lo que el asistente recuerda",
    addMemory: "+ Añadir",
    footer: "{count}/{max} entradas · hasta {chars} caracteres",
    sections: { profile: "Perfil", instructions: "Instrucciones" },
  }}
/>
```

The drawer takes the same object as `options.coreMemoryLabels`; its `title`
is also the tooltip of the brain button.

### IntegrationsModal

Modal where the **end user** connects their **own** third-party accounts —
the apps you enabled for tenants of the assistant, each with the accounts
*that* tenant has connected. Never the workspace-wide accounts you connected
as an admin, and never another tenant's.

In the drawer it is opened from a stack of the apps' own logos in the header,
which **appears on its own** when the assistant offers apps to its tenants and
stays out of the way — no button, no request — when it does not:

```tsx
<ChatDrawer
  assistantId="my-assistant"
  tenantId="acme-corp"
  subtenantId="user-123"
  options={{
    // showIntegrationsButton defaults to true and only shows the control when
    // there is something behind it. Set it to false to keep it out entirely.
    showIntegrationsButton: false,
    integrationsLabel: 'Connected apps',
    maxIntegrationLogos: 6,   // rest are counted in a +N box; fewer if the
                              // header is narrow
  }}
/>
```

It knows without asking because the assistant says so: the API returns
`tenantIntegrations: { enabled, count }` on the assistant the drawer already
fetches for its header, so an assistant that offers nothing costs no extra
request. While the listing is on its way, `count` holds the header's place with
that many dimmed circles, instead of the control appearing a moment later and
pushing the title sideways.

An older deployment omits the field entirely. That is read as *cannot tell*, not
as *no* — the listing is requested and the control appears if there is anything
behind it, exactly as before.

Connected apps come first in the stack and unconnected ones are dimmed, so it
doubles as the status.

Because a row of small logos is discoverable only once you know what it is, a
strip above the composer says it in words — with the same logos, and a close
button. Closing it animates towards the header, so what was dismissed is
understood to still be there, and the dismissal is remembered per assistant and
tenant/subtenant: the same end user is never told twice, the next one still is.

```tsx
options={{
  showIntegrationsHint: true,          // default
  integrationsHintLabel: 'Connect your apps',
  // Unset, it reads "Connect your apps" and becomes "Explore connected apps"
  // once the end user has connected one.
}}
```

#### Switching an app off for one message

A connected app is offered to every message from then on, and *"not this one"*
used to mean disconnecting the account — throwing away an authorisation to get
it back through another OAuth round trip.

The composer therefore carries a switch listing the apps the end user has
connected. Anything switched off sits out the next message: its tools are not
loaded and cost no prompt tokens, and the account stays connected. It appears
only once they have connected something, because with nothing connected there
is nothing to switch.

```tsx
options={{
  showIntegrationsToggle: true,             // default
  integrationsToggleLabel: 'Apps in this chat',
}}
```

The choice lasts as long as the drawer is mounted and travels with each message
as `disabledIntegrations`. Nothing is remembered on the server, so a fresh
conversation starts with everything on again.

Driving it yourself, without the drawer:

```tsx
const { sendMessage } = useDevicChat({
  assistantId: 'my-assistant',
  disabledIntegrations: ['gmail'],       // every message from this hook
});

// …or for one message only. `[]` sends this one with everything on.
sendMessage('summarise this', { disabledIntegrations: ['gmail', 'notion'] });
```

It is a deny list over the end user's **own** connected apps: what you do not
name keeps working, and your assistant's own tools stay governed by
`enabledTools`.

Or standalone, with your own trigger:

```tsx
<IntegrationsModal
  isOpen={open}
  onClose={() => setOpen(false)}
  assistantId="my-assistant"
  tenantId="acme-corp"        // falls back to the provider's
  subtenantId="user-123"      // falls back to the provider's
  onChange={(apps) => console.log(apps.filter((a) => a.connected))}
/>
```

Requires the assistant (or its environment) to enable tenant integrations and
list the apps on offer — nothing outside that list is connectable — and the
API key to allow `/api/v1/tenant-integrations/*` (included in the devic-ui key
preset).

The apps are shown as a searchable grid of cards; connecting opens the
provider's consent screen in a pop-up and refreshes as soon as it closes. If the
browser blocks the pop-up, the authorisation URL is offered as a link instead.

**One account per app.** A tenant that connects an app again is switching
account, not adding one: the previous account is retired server-side. Two
accounts for the same app would be indistinguishable — the run has to pick one,
and the end user cannot see which.

To put the same stack somewhere else, or to know whether an assistant offers
anything at all before rendering your own control, use the pieces directly. The
listing is loaded once and shared, so the launcher and the modal never ask for
it twice:

```tsx
const apps = useIntegrations({ assistantId, tenantId, enabled: true });

{apps.offered && <MyButton count={apps.integrations.length} />}
<IntegrationsLauncher state={apps} onClick={open} dark />
<IntegrationsModal isOpen={isOpen} onClose={close} state={apps} {...scope} />
```

Opened from the drawer it inherits the drawer's colours and font. Standalone,
pass them yourself with `theme` (same names as the drawer's style options) —
both dialogs render through a portal, so nothing cascades into them on its own:

```tsx
<IntegrationsModal
  ...
  theme={{ backgroundColor: '#1a1a1a', textColor: '#e6e6e6', color: '#e8833a',
           secondaryBackgroundColor: '#0f0f0f', borderColor: '#333' }}
/>
```

#### IntegrationsPanel — the same thing in a page, not over it

`IntegrationsModal` is a backdrop and a portal around `IntegrationsPanel`.
Render the panel yourself and the same cards, search and MCP section drop into a
settings page as an ordinary block — no overlay, no portal, no `isOpen`:

```tsx
import { IntegrationsPanel } from '@devicai/ui';

<section className="settings-card">
  <IntegrationsPanel
    assistantId="my-assistant"
    tenantId="acme-corp"      // falls back to the provider's
    subtenantId="user-123"
    theme={myTheme}
  />
</section>
```

Everything the modal does, it does: connecting, the consent pop-up, the
credentials form, disconnecting, and the tenant's own MCP servers below the
apps. Same props too — `state` and `mcpState` to share a listing you already
loaded, `onChange`, `apiKey`/`baseUrl`.

Its own parts are optional, because a host that already has a heading and a
toolbar does not need a second one:

```tsx
<IntegrationsPanel
  assistantId="my-assistant"
  state={apps}                // loaded by you, shared with your own controls
  showHeader={false}          // no plug icon, no title
  showSearch={false}          // no search field
  showFooter={false}          // no privacy note, no Refresh — call apps.refresh()
  className="my-panel"
/>
```

It takes the width it is given and grows with its content, so the page decides
where it ends. Give it a height and the cards scroll inside it instead.

Two things it does not inherit: the surrounding palette, which is what `theme`
is for — the panel draws in its own variables in both shapes — and the page's
Escape key, which it leaves alone unless you pass `onClose` (then the header
gets a close button too, and Escape calls it).

`active={false}` renders nothing while keeping what it has already loaded — that
is how the modal closes without paying for the whole listing again on reopen.

### AICommandBar

A floating command bar (similar to Spotlight/Command Palette) for quick AI interactions.

```tsx
import { AICommandBar } from '@devicai/ui';

<AICommandBar
  assistantId="my-assistant"
  options={{
    shortcut: 'cmd+k',           // Keyboard shortcut to open
    placeholder: 'Ask AI...',
    position: 'fixed',           // 'inline' | 'fixed'
    fixedPlacement: { bottom: 20, right: 20 },
    showResultCard: true,        // Show response in a card
    showShortcutHint: true,      // Show shortcut badge

    // Commands (slash commands)
    commands: [
      {
        keyword: 'summarize',
        description: 'Summarize content',
        message: 'Please summarize this page.',
        icon: <SummarizeIcon />,
      },
    ],

    // History
    enableHistory: true,
    maxHistoryItems: 50,

    // Theming
    backgroundColor: '#ffffff',
    textColor: '#1f2937',
    borderColor: '#e5e7eb',
    borderRadius: 12,
  }}

  // Callbacks
  onResponse={({ message, toolCalls, chatUid }) => {}}
  onSubmit={(message) => {}}
  onToolCall={(toolName, params) => {}}
  onError={(error) => {}}
  onOpen={() => {}}
  onClose={() => {}}

  // Integration with ChatDrawer
  onExecute="openDrawer"         // 'callback' | 'openDrawer'
  chatDrawerRef={drawerRef}      // Required when onExecute="openDrawer"

  // Controlled mode
  isVisible={true}
  onVisibilityChange={(visible) => {}}
/>
```

#### AICommandBar with ChatDrawer Integration

```tsx
import { useRef } from 'react';
import { AICommandBar, ChatDrawer, ChatDrawerHandle } from '@devicai/ui';

function App() {
  const drawerRef = useRef<ChatDrawerHandle>(null);

  return (
    <>
      <AICommandBar
        assistantId="my-assistant"
        onExecute="openDrawer"
        chatDrawerRef={drawerRef}
        options={{
          shortcut: 'cmd+k',
          showResultCard: false,
        }}
      />
      <ChatDrawer ref={drawerRef} assistantId="my-assistant" />
    </>
  );
}
```

#### AICommandBar Handle (ref methods)

```tsx
const commandBarRef = useRef<AICommandBarHandle>(null);

// Methods available via ref
commandBarRef.current?.open();
commandBarRef.current?.close();
commandBarRef.current?.toggle();
commandBarRef.current?.focus();
commandBarRef.current?.submit('Hello!');
commandBarRef.current?.reset();
```

### AIGenerationButton

A button component for triggering AI generation with three interaction modes: direct, modal, or tooltip.

```tsx
import { AIGenerationButton } from '@devicai/ui';

// Modal mode (default) - opens a modal for user input
<AIGenerationButton
  assistantId="my-assistant"
  options={{
    mode: 'modal',
    modalTitle: 'Generate with AI',
    modalDescription: 'Describe what you want to generate.',
    placeholder: 'E.g., Create a product description...',
    confirmText: 'Generate',
    cancelText: 'Cancel',
  }}
  onResponse={({ message, toolCalls }) => {
    console.log('Generated:', message.content.message);
  }}
/>

// Direct mode - sends predefined prompt immediately
<AIGenerationButton
  assistantId="my-assistant"
  options={{
    mode: 'direct',
    prompt: 'Generate a summary of this content',
    label: 'Summarize',
    loadingLabel: 'Summarizing...',
  }}
  onResponse={({ message }) => setSummary(message.content.message)}
/>

// Tooltip mode - shows inline input
<AIGenerationButton
  assistantId="my-assistant"
  options={{
    mode: 'tooltip',
    tooltipPlacement: 'bottom',  // 'top' | 'bottom' | 'left' | 'right'
    tooltipWidth: 350,
  }}
  onResponse={handleGeneration}
/>
```

#### AIGenerationButton Options

```tsx
<AIGenerationButton
  assistantId="my-assistant"
  options={{
    // Mode
    mode: 'modal',               // 'direct' | 'modal' | 'tooltip'
    prompt: 'Predefined prompt', // Required for direct mode

    // Labels
    label: 'Generate with AI',
    loadingLabel: 'Generating...',
    placeholder: 'Describe what you want...',
    modalTitle: 'Generate with AI',
    modalDescription: 'Optional description',
    confirmText: 'Generate',
    cancelText: 'Cancel',

    // Button styling
    variant: 'primary',          // 'primary' | 'secondary' | 'outline' | 'ghost'
    size: 'medium',              // 'small' | 'medium' | 'large'
    icon: <CustomIcon />,        // Custom icon
    hideIcon: false,
    hideLabel: false,            // Icon-only button

    // Tooltip options
    tooltipPlacement: 'top',
    tooltipWidth: 300,

    // Tool call display
    toolRenderers: {
      search_docs: (input, output) => (
        <div>Found {output.count} results</div>
      ),
    },
    toolIcons: {
      search_docs: <SearchIcon />,
    },
    processingMessage: 'Processing...',

    // Theming
    color: '#3b82f6',
    backgroundColor: '#ffffff',
    textColor: '#1f2937',
    borderColor: '#e5e7eb',
    borderRadius: 8,
    zIndex: 10000,
  }}

  // Callbacks
  onResponse={({ message, toolCalls, chatUid }) => {}}
  onBeforeSend={(prompt) => modifiedPrompt}  // Modify prompt before sending
  onError={(error) => {}}
  onStart={() => {}}
  onOpen={() => {}}
  onClose={() => {}}

  // Other props
  modelInterfaceTools={[...]}
  tenantId="tenant-123"
  tenantMetadata={{ userId: '456' }}
  disabled={false}
/>
```

#### AIGenerationButton Handle (ref methods)

```tsx
const buttonRef = useRef<AIGenerationButtonHandle>(null);

// Trigger generation programmatically
const result = await buttonRef.current?.generate('Custom prompt');

// Open/close modal or tooltip
buttonRef.current?.open();
buttonRef.current?.close();
buttonRef.current?.reset();

// Check processing state
if (buttonRef.current?.isProcessing) { ... }
```

## Hooks

### useDevicChat

Main hook for chat functionality.

```tsx
const {
  messages,      // ChatMessage[]
  chatUid,       // string | null
  isLoading,     // boolean
  status,        // 'idle' | 'processing' | 'completed' | 'error'
  error,         // Error | null
  queuedCount,   // number — messages accepted but not seen by the model yet
  queueEnabled,  // boolean — whether this assistant takes messages while busy
  pinnedMessages, // PinnedMessage[] — stored on the conversation
  pinMessage,    // (messageUid) => Promise<void>
  unpinMessage,  // (messageUid) => Promise<void>
  sendMessage,   // (message, options?) => Promise<SendMessageResult>
  clearChat,     // () => void
  loadChat,      // (chatUid: string) => Promise<void>
  stopChat,      // (scope?: 'turn' | 'conversation') => Promise<StopResult>
} = useDevicChat({
  assistantId: 'my-assistant',
  chatUid: 'optional-existing-chat',
  apiKey: 'override-key',
  baseUrl: 'https://api.devic.ai',
  tenantId: 'tenant-123',
  tenantMetadata: { userId: '456' },
  enabledTools: ['tool1', 'tool2'],
  modelInterfaceTools: [...],
  pollingInterval: 1000,        // Overrides the provider's (ms, min 250)
  streaming: false,             // Overrides the provider's (SSE instead of polling)
  messageQueue: undefined,      // Follows the assistant's setting; true/false pins it
  onMessageSent: (message) => {},
  onMessageReceived: (message) => {},
  onToolCall: (toolName, params) => {},
  onError: (error) => {},
  onChatCreated: (chatUid) => {},
});
```

### useAICommandBar

Hook for building custom command bar UIs.

```tsx
import { useAICommandBar } from '@devicai/ui';

const {
  isVisible,           // boolean
  open,                // () => void
  close,               // () => void
  toggle,              // () => void
  inputValue,          // string
  setInputValue,       // (value: string) => void
  inputRef,            // RefObject<HTMLInputElement>
  focus,               // () => void
  isProcessing,        // boolean
  currentToolSummary,  // string | null
  toolCalls,           // ToolCallSummary[]
  result,              // CommandBarResult | null
  error,               // Error | null
  history,             // string[]
  showingHistory,      // boolean
  showingCommands,     // boolean
  filteredCommands,    // AICommandBarCommand[]
  submit,              // (message?: string) => Promise<void>
  reset,               // () => void
  handleKeyDown,       // (e: KeyboardEvent) => void
} = useAICommandBar({
  assistantId: 'my-assistant',
  options: { shortcut: 'cmd+k' },
  onResponse: (result) => {},
  onError: (error) => {},
});
```

### useAIGenerationButton

Hook for building custom generation button UIs.

```tsx
import { useAIGenerationButton } from '@devicai/ui';

const {
  isOpen,              // boolean - modal/tooltip open state
  isProcessing,        // boolean
  inputValue,          // string
  setInputValue,       // (value: string) => void
  error,               // Error | null
  result,              // GenerationResult | null
  toolCalls,           // ToolCallSummary[]
  currentToolSummary,  // string | null
  inputRef,            // RefObject<HTMLTextAreaElement>
  open,                // () => void
  close,               // () => void
  generate,            // (prompt?: string) => Promise<GenerationResult | null>
  reset,               // () => void
  handleKeyDown,       // (e: KeyboardEvent) => void
} = useAIGenerationButton({
  assistantId: 'my-assistant',
  options: { mode: 'modal' },
  onResponse: (result) => {},
  onBeforeSend: (prompt) => prompt,
  onError: (error) => {},
  onStart: () => {},
});
```

### useAssistantInfo

What the API says about an assistant — name, avatar, whether it offers connected
apps — fetched **at most once per assistant**, however many components ask.

The drawer uses it for its header. Export exists because a host that builds its
own header, or its own connected-apps control, needs the same answer, and asking
for it twice is what this avoids. The promise is cached, not the result, so a
second caller arriving mid-request waits for the first one.

```tsx
import { useAssistantInfo, forgetAssistant } from '@devicai/ui';

const { assistant, settled } = useAssistantInfo({
  assistantId: 'my-assistant',
  client,                       // DevicApiClient
  baseUrl: 'https://api.devic.ai',
  credential: apiKey ?? 'session',  // separates accounts in the cache
  enabled: true,
});

// Gate on `settled`, never on `assistant`: a null before it has settled only
// means "not yet", and reading it as "no" makes controls flicker.
if (settled && assistant?.tenantIntegrations?.enabled) {
  ...
}
```

A failure resolves to `assistant: null` with `settled: true` — not knowing is an
ordinary outcome, and every caller should have something reasonable to do
without the answer.

`forgetAssistant(baseUrl, assistantId, credential?)` drops the cached answer, so
the next ask reaches the API. Use it after changing the assistant from your own
admin UI; a page that only chats never needs it.

### useModelInterface

Hook for implementing the Model Interface Protocol.

```tsx
const {
  toolSchemas,           // Tool schemas to send to API
  isClientTool,          // (name: string) => boolean
  handleToolCalls,       // (toolCalls: ToolCall[]) => Promise<{ responses, widgetCalls, toolSchemas }>
  extractPendingToolCalls, // (messages: ChatMessage[]) => ToolCall[]
  resolvePendingToolCalls, // (realtime: RealtimeChatHistory) => ToolCall[] — includes calls to tools no longer loaded
} = useModelInterface({
  tools: [
    {
      toolName: 'get_user_location',
      schema: {
        type: 'function',
        function: {
          name: 'get_user_location',
          description: 'Get user location',
          parameters: { type: 'object', properties: {} }
        }
      },
      callback: async () => ({ lat: 40.7, lng: -74.0 })
    }
  ],
  onToolExecute: (toolName, params) => {},
  onToolComplete: (toolName, result) => {},
  onToolError: (toolName, error) => {},
});
```

### usePolling

Hook for polling real-time chat history.

```tsx
const {
  data,       // RealtimeChatHistory | null
  isPolling,  // boolean
  error,      // Error | null
  start,      // () => void
  stop,       // () => void
  refetch,    // () => Promise<void>
} = usePolling(
  chatUid,
  async () => client.getRealtimeHistory(assistantId, chatUid),
  {
    interval: 1000,
    enabled: true,
    stopStatuses: ['completed', 'error'],
    onUpdate: (data) => {},
    onStop: (data) => {},
    onError: (error) => {},
  }
);
```

## API Client

Use the API client directly for advanced use cases.

```tsx
import { DevicApiClient } from '@devicai/ui';

const client = new DevicApiClient({
  apiKey: 'your-api-key',
  baseUrl: 'https://api.devic.ai',
});

// Get assistants
const assistants = await client.getAssistants();

// Send message (async mode)
const { chatUid } = await client.sendMessageAsync('my-assistant', {
  message: 'Hello!',
  tenantId: 'tenant-123',
});

// Poll for results
const result = await client.getRealtimeHistory('my-assistant', chatUid);

// Send tool responses
await client.sendToolResponses('my-assistant', chatUid, [
  { tool_call_id: 'call_123', content: { result: 'data' }, role: 'tool' }
]);
```

## Theming

Customize appearance with CSS variables:

```css
.devic-chat-drawer {
  --devic-primary: #1890ff;
  --devic-primary-hover: #40a9ff;
  --devic-primary-light: #e6f7ff;
  --devic-bg: #ffffff;
  --devic-bg-secondary: #f5f5f5;
  --devic-text: #333333;
  --devic-text-secondary: #666666;
  --devic-text-muted: #999999;
  --devic-border: #e8e8e8;
  --devic-shadow: 0 4px 12px rgba(0, 0, 0, 0.15);
  --devic-radius: 8px;
  --devic-radius-sm: 4px;
  --devic-radius-lg: 16px;
}
```

Or use the `color` option in ChatDrawer:

```tsx
<ChatDrawer
  options={{ color: '#ff4081' }}
/>
```

## Translations

Every text the library renders itself — the drawer header, the composer, the
buttons, tooltips and dialogs — goes through a dictionary you can replace.
It is a plain `English text → your text` map:

```tsx
<DevicProvider
  apiKey="devic-xxx"
  translations={{
    'New chat': 'Nueva conversación',
    'Type a message...': 'Escribe un mensaje...',
    'Close chat': 'Cerrar el chat',
    'Send message': 'Enviar mensaje',
  }}
>
  <ChatDrawer assistantId="my-assistant" />
</DevicProvider>
```

That is the whole mechanism. There is no i18n runtime bundled here and no key
catalogue to learn: the key is what you see on screen, and the values come
from whatever you already use — i18next, react-intl, a JSON file per locale.
Hand it the strings for the current language and re-render when it changes:

```tsx
const { t, i18n } = useTranslation('devic');

<DevicProvider
  apiKey="devic-xxx"
  // Re-created when the language changes, which is what re-renders the widget.
  translations={useMemo(
    () => ({
      'New chat': t('newChat'),
      'Type a message...': t('inputPlaceholder'),
    }),
    [i18n.language]
  )}
>
```

**Anything you leave out stays in English**, so a partial dictionary is fine —
translate the drawer today and the apps dialog when you get to it.

### Placeholders

Texts that carry a value use `{name}` placeholders. Keep them in the
translation; they are filled after the lookup, so they may be reordered:

```tsx
translations={{
  '{count} messages': '{count} mensajes',
  'Resets in {count} minutes.': 'Quedan {count} minutos para el reinicio.',
  '{label} — {count} switched off': '{count} desactivadas de {label}',
}}
```

Counted texts come in a singular and a plural entry (`1 message` and
`{count} messages`), so a language that inflects differently has somewhere to
say so.

### Per component

Each component takes its own `translations`, merged on top of the provider's.
Use it when one widget must read differently from the rest of the page:

```tsx
<ChatDrawer
  assistantId="support"
  options={{ translations: { 'New chat': 'Nueva consulta' } }}
/>
```

Available on `ChatDrawer`, `AICommandBar`, `AIGenerationButton` and
`AIElementWrapper`, and it reaches everything they mount — the message list,
the composer and the dialogs they open. For anything else, wrap a subtree:

```tsx
import { DevicTranslationsProvider } from '@devicai/ui';

<DevicTranslationsProvider translations={{ Close: 'Cerrar' }}>
  <IntegrationsPanel assistantId="my-assistant" />
</DevicTranslationsProvider>
```

Later layers win: provider → enclosing component → the component's own option.

### What takes precedence

Texts that already have an option of their own (`welcomeMessage`,
`inputPlaceholder`, `title`, `integrationsLabel`, `coreMemoryLabels`, …) keep
winning over the dictionary — the dictionary only supplies their defaults. So
a host that has always set `inputPlaceholder` sees no change, and one that
never did gets it translated.

### The full list

[TRANSLATIONS.md](./TRANSLATIONS.md) lists every text, grouped by where it
appears. Two things to watch: copy the key exactly (same case, same `…` and
`·`), and note that `AIElementWrapper` has shipped Spanish defaults since it
was added, so its keys are Spanish.

### Reading the dictionary yourself

`useTranslations` returns the same translator the components use, for a custom
UI built on `useDevicChat`:

```tsx
const t = useTranslations();
<button>{t('Send message')}</button>
```

## Message Queue

Assistants can be configured to accept messages sent while they are still
answering. On those, the drawer keeps the input open during a run: **stop** and
**send** are shown together, a line above the input says what will happen to
what you write, and a queued message is drawn as a bubble that has not landed
yet — dashed, dimmed, and labelled `Queued` — until the assistant picks it up.

Nothing changes for an assistant that does not queue: the input closes while it
works, exactly as before, and the stop button stays clickable.

```tsx
<ChatDrawer
  assistantId="my-assistant"
  options={{
    // Follows the assistant's own setting by default. Pass a boolean to pin it
    // (`false` keeps the input closed during a run, whatever the assistant says).
    messageQueue: undefined,
    hideQueueNotice: false,
    queueNoticeRenderer: ({ queuedCount, willProcess, alert }) => (
      <MyNotice count={queuedCount} kind={willProcess} error={alert} />
    ),
  }}
/>
```

`sendMessage` reports what became of the message, which is what lets a custom
input put the text back when the conversation turns it down:

```tsx
const result = await sendMessage('are you there?');
if ('rejected' in result) {
  // 'chat_busy'   — this assistant does not queue and is working
  // 'queue_full'  — it does, and the queue is at its ceiling
  // 'error'       — anything else; also reported through onError
  restore(result.restoredText);
} else if (result.queued) {
  // 'after_delay' — an idle conversation collecting an input-delay window
  // 'next_turn'   — a run is in flight and will pick it up on its next turn
  // 'on_resume'   — waiting on a subagent or a tool response
  console.log(result.queuePosition, result.willProcess);
}
```

There are two stop scopes. `turn` gracefully stops only the current assistant
response and leaves asynchronous subagents running. `conversation` cancels the
logical run, terminates its active subagents and suppresses late child results.
Both discard anything queued behind the run — answering it would be the
opposite of what was asked — and hand the text back:

```tsx
const turn = await stopChat('turn');
const cancelled = await stopChat('conversation');
console.log(cancelled.cancelledSubagentIds);
```

The hook and raw API client retain `turn` as their backward-compatible default.
The built-in drawer makes **Cancel conversation and subagents** the primary stop
button and exposes **Stop current response** in its adjacent menu. Conversation
cancel remains available after the parent answer settles while asynchronous
children are still running.

A later real user message starts a new logical run in the same conversation;
results from children belonging to the cancelled run remain fenced off.

Queue bubbles are styled through three variables, so they can be made louder
than the deliberately quiet default:

```css
.devic-chat-drawer {
  --devic-queued-accent: #ad6800;
  --devic-queued-bubble-bg: #fffbe6;
  --devic-queued-border: #ffd666;
}
```

## Model Interface Protocol

The Model Interface Protocol allows you to define client-side tools that the assistant can call during a conversation.

```tsx
const locationTool: ModelInterfaceTool = {
  toolName: 'get_user_location',
  schema: {
    type: 'function',
    function: {
      name: 'get_user_location',
      description: 'Get the user current geographic location',
      parameters: {
        type: 'object',
        properties: {},
      }
    }
  },
  callback: async () => {
    return new Promise((resolve, reject) => {
      navigator.geolocation.getCurrentPosition(
        (pos) => resolve({
          latitude: pos.coords.latitude,
          longitude: pos.coords.longitude,
        }),
        (err) => reject(err)
      );
    });
  }
};

<ChatDrawer
  assistantId="my-assistant"
  modelInterfaceTools={[locationTool]}
/>
```

### Tools that are no longer loaded

Tools often depend on the screen the user is on, so the model can call one that is gone by the time the call arrives — the user navigated away while the assistant was still working. The API keeps the conversation in `waiting_for_tool_response` until every client-side call is answered, so an unanswered call would block the conversation.

When that happens the components wait up to 5 seconds (`unavailableToolGraceMs` on `useModelInterface`) for the tool to be registered — the screen the model just navigated to may still be mounting — and run it if it shows up. Otherwise the call is answered with an error the model can read, and the run continues:

```json
{ "error": "Tool \"go_to_study_step\" is not available: ...", "errorType": "TOOL_UNAVAILABLE" }
```

Backend tools that answer asynchronously (`pendingAsyncToolCalls` in the realtime state) are never answered by the client.

If the assistant has **Timed Pause & Resume** enabled and calls
`pause_and_resume`, the backend stores the Model Interface schemas that were
sent with that turn. When the scheduled continuation runs, those same tools are
available without the browser resending them. The drawer renders the
`paused_for_resume` state without polling continuously.

The built-in pause card shows the deadline and reason and offers **Resume now**.
That action atomically claims the pending pause, closes its original tool call
with a provider-compatible tool response that tells the model the user ended
the wait early. That response carries the original pause timestamp, actual
resume timestamp, elapsed time, original deadline, requested duration, and
remaining time so the model can determine whether enough time passed. The UI
then follows the continuation over the existing realtime stream. It does not
create a second user message and the saved Model Interface tools remain
available on the resumed turn.

Use `options.pauseWidgetRenderer` to replace only the presentation. Its props
include `pausedUntil`, `pausedReason`, `isResuming`, `error`, and the working
`resumeNow()` action. A fully custom composer receives the same fields through
`CustomPromptBoxProps`; a headless integration can call `resumeNow()` and read
the pause state directly from `useDevicChat`.

Conversation-level cancel closes the pause and prevents either the scheduled or
manual continuation from reviving it.

## React Native (`@devicai/ui/core`)

`@devicai/ui/core` is the chat's logic without any of its views: the provider,
`useDevicChat`, the API client and the types. Nothing it reaches imports
`react-dom`, CSS, `markdown-to-jsx` or `blobatar`, and nothing touches
`window`, `document` or `localStorage` while loading, so Metro bundles it for
iOS and Android with no aliases. `react-dom` and `markdown-to-jsx` are optional
peers: an app that only imports `core` does not need `react-dom`.

```tsx
import { fetch as expoFetch } from 'expo/fetch';
import { DevicProvider, useDevicChat } from '@devicai/ui/core';

export function App() {
  return (
    <DevicProvider
      getTenantSession={getSessionFromYourBackend}
      fetch={expoFetch}   // optional: lets `streaming` actually stream
      streaming
    >
      <Chat />
    </DevicProvider>
  );
}

function Chat() {
  const chat = useDevicChat({ assistantId: 'my-assistant' });
  // chat.messages, chat.pendingToolApprovals / chat.resolveToolApprovals,
  // chat.limitExceeded, chat.handedOff… drawn with your own components.
  const attach = (asset: { uri: string; fileName: string; mimeType: string }) =>
    chat.sendMessage('Here it is', {
      files: [{ uri: asset.uri, name: asset.fileName, type: asset.mimeType }],
    });
  return null;
}
```

- **Attachments.** `sendMessage({ files })`, `client.uploadFile` and
  `client.transcribeAudio` take a browser `File`/`Blob` or React Native's
  `{ uri, name, type }`, and send it as multipart untouched: no `FileReader`,
  no `arrayBuffer()`.
- **Streaming.** React Native's global `fetch` has no readable body. With
  `streaming` on and that `fetch`, the hook notices, reads the state at once
  and keeps polling every `pollingInterval`, exactly as against an API without
  the stream route; no error reaches `onError`. Pass `fetch` from `expo/fetch`
  (on the provider, or per hook) to follow the reply over server-sent events.
- **Voice.** The live-voice controller is loaded only when `voice.start()` is
  called on a hook created with `liveVoice: { enabled: true }`. Leave it off
  and no audio API is ever touched.

Everything exported from `@devicai/ui/core` is also exported from
`@devicai/ui`, which is unchanged for the web.

## TypeScript

All types are exported:

```tsx
import type {
  // Chat types
  ChatMessage,
  ChatFile,
  ChatDrawerOptions,
  ChatDrawerHandle,
  SubagentActivity,
  SubagentActivityStatus,
  SubagentActivityTrayProps,

  // AICommandBar types
  AICommandBarOptions,
  AICommandBarHandle,
  AICommandBarCommand,
  CommandBarResult,
  ToolCallSummary,

  // AIGenerationButton types
  AIGenerationButtonOptions,
  AIGenerationButtonHandle,
  AIGenerationButtonMode,
  GenerationResult,

  // Tool types
  ModelInterfaceTool,
  ModelInterfaceToolSchema,
  ToolCall,
  ToolCallResponse,

  // API types
  RealtimeChatHistory,
  StopScope,
  StopChatResponse,
  AssistantSpecialization,
  DevicApiClientConfig,
  TenantSessionToken,

  // Hook types
  UseDevicChatOptions,
  UseAssistantInfoOptions,
  AssistantInfoState,
} from '@devicai/ui';
```

## License

MIT

# Live voice (0.61.0)

Enable with `options={{ liveVoice: { enabled: true } }}` on `ChatDrawer`, after enabling voice on the assistant. The composer gains a Start voice button (a waveform, next to Send) and a new conversation shows an invitation card the person can close (remembered per assistant); `liveVoice.invitation` swaps that card for your own component or, as `false`, removes it. Reuses the existing SSE for messages and tools; WebRTC carries audio. See [Live voice integration](docs/live-voice.md) for backend requirements, tenant sessions, lifecycle, recordings and headless hooks. No OpenAI key is needed in the browser.
