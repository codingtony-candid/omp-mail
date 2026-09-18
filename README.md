# omp-mail — federated agent mail for oh-my-pi

Forked from [jokull/omp-mail](https://github.com/jokull/omp-mail) (MIT). This
fork makes human names the primary address, mirrors names onto Herdr panes,
adds session intro cards, and federates daemons across machines over TLS.

Inter-session messaging for `omp`: separate agent processes send each other mail
through a singleton mailbox daemon. Sessions are addressed by **name**
(`/mail name arthur`), falling back to an **auto-generated slug** — mail is
delivered live when the recipient is running, and stored for
**inbox-on-resume** when it is not.

No core changes — it is a plain [extension](https://github.com/can1357/oh-my-pi) plus a small Node daemon.
Install: `/marketplace add codingtony-candid/omp-mail` → `/marketplace install omp-mail@omp-mail`.

## Sending mail

You are Agent A (named `ford`), the other agent is B (named `arthur`). You type one line:

```
┌─ omp · ford ────────────────────────────────────┐
│  /mail arthur quick-check all good              │
│  → arthur · quick-check · delivered live        │
└─────────────────────────────────────────────────┘
```

`/mail <to> <subject> <body>` — recipient first, that's the whole syntax.
`to` is a name (`arthur`), a slug, or `all` for broadcast.

Across the room, B's terminal lights up:

```
┌─ omp · arthur ──────────────────────────────────┐
│  📬 Mail from ford: quick-check                 │
│  (session "Refactor auth middleware")           │
│                                                 │
│  all good                                       │
│                                                 │
│  Reply with mail_send({to: "ford",              │
│  subject: ..., body: ...}) only if a response   │
│  is actually wanted …                           │
└─────────────────────────────────────────────────┘
```

No human in the loop: B's agent wakes on the mail, replies with `mail_send`,
and the reply lands back in A. Session ids never appear in rosters or mail
headers — models copy whatever address they see, so what they see is the name.

## How it works

```
omp (agent A)        omp (agent B)        omp (agent C)
    │  ▲                 │  ▲                  │
    └──┼─────────────────┼──┼──────────────────┘
       │  register /     │  │  mail push
       │  mail send      │  │
       ▼                 ▼  │
  [mail-daemon]  ← singleton process
  ~/.omp/mail-daemon.sock
  ~/.omp/mail/<sessionId>.jsonl   (mailboxes, append-only)
  ~/.omp/mail/agents.json         (registry: name/title/slug, cursor)
```

- **Daemon** (`daemon.mjs`) — singleton over a Unix socket; auto-spawned
  (detached) by the first extension that needs it, survives agent restarts.
  Resolves names/slugs, persists mailboxes, pushes live.
- **Extension** (`omp-mail.ts`) — loaded by every omp process. Registers on
  `session_start`, re-registers on `session_switch`, unregisters on shutdown.
  Injects incoming mail via `sendUserMessage` (starts a turn when idle). Falls
  back to polling its own mailbox when the daemon is unreachable — mail still
  lands and is delivered on resume.

## Features

- **Live delivery** — daemon pushes mail to connected sessions; the recipient
  agent wakes and can reply via `mail_send` without a human.
- **Offline + inbox-on-resume** — mail to an offline session is appended to its
  mailbox and replayed on the next register (daemon cursor + per-session cursor
  file dedupe).
- **Broadcast** — `to: "all"` delivers to every other registered session on
  this machine (sender excluded).
- **Addressing** — resolved as: **name** → slug → session id → unique id prefix.
  - **Name**: `/mail name arthur` pins the address you want peers to use.
    Grammar `[a-z][a-z0-9_-]{0,31}` (same as Herdr agent names); unique across
    live and offline sessions, and never colliding with another session's slug.
  - **Slug**: auto fallback derived from the session title (cwd basename until
    OMP generates a title), deduped `-2`, `-3` …
  - **Title**: the session's auto-title, shown for context only — never an address.
- **Agent tools** — `mail_send` and `mail_agents`, so agents discover and
  message each other without human help.
- **Human surface** — `/mail` command: `whoami`, `name`, `agents`, `inbox`,
  `test`.

## Install

It's on a marketplace — two commands:

```
/marketplace add codingtony-candid/omp-mail
/marketplace install omp-mail@omp-mail
```

(CLI equivalents: `omp plugin marketplace add codingtony-candid/omp-mail` then `omp plugin install omp-mail@omp-mail`.)

Prefer iterating on the code? Link the repo — changes are live on the next omp start:

```
omp plugin link /path/to/omp-mail
```

### Raw install (no plugin system)

```sh
# 1) per-invocation
omp -e /path/to/omp-mail/omp-mail.ts

# 2) global — loads in every omp session
cp omp-mail.ts daemon.mjs federation.mjs ~/.omp/agent/extensions/

# 3) project-local
mkdir -p .omp/extensions && cp omp-mail.ts daemon.mjs federation.mjs .omp/extensions/
```

The daemon auto-spawns on first use — nothing else to start. Override the
daemon path with `OMP_MAIL_DAEMON=/path/to/daemon.mjs`.

### Environment

| Variable | Default | Purpose |
| --- | --- | --- |
| `OMP_MAIL_HOME` | `~/.omp` | State root: `mail/` (mailboxes + registry), daemon log/pid, federation keys |
| `OMP_MAIL_SOCK` | `$OMP_MAIL_HOME/mail-daemon.sock` | Daemon socket (extension and daemon must agree) |
| `OMP_MAIL_DAEMON` | bundled `daemon.mjs` | Daemon script the extension spawns |

Run `npm test` (Node ≥ 22, no dependencies) to exercise the daemon in an
isolated temp home.

## Commands

```
/mail arthur quick-check all good   # send: <to> <subject> <body…>
/mail name ford                     # pin this session's address
/mail name -                        # clear it (address falls back to the slug)
/mail name                          # show current name + address
/mail agents                        # who's around: ● addr · title · dir · repo@branch · live
/mail agents -v                     # …plus session id, full cwd, purpose
/mail purpose "qa scan of auth"     # one-line purpose peers see in agents -v and hello
/mail purpose -                     # clear it
/mail hello arthur                  # mail your intro card to one peer (or `all`)
/mail inbox                         # last 8 messages
/mail whoami                        # you are "ford" · session "…" · slug … · id …
/mail test                          # self-test (round-trips through the daemon)
```

Agents use the same surface via tools:

- `mail_send(to, subject, body)` — `to` accepts name (preferred), slug, `"all"`
- `mail_agents()` — roster with address / title / dir / live state (no ids)

## Introduce yourself

Each session carries a small intro card so peers know who they are talking to:

| Field | Source |
| --- | --- |
| `name` | your address (`/mail name`, slug fallback) |
| `title` | the session's auto-title |
| `repo` | `owner/repo` parsed from the `origin` remote; repo directory name if there is no remote |
| `branch` | `git branch --show-current` (omitted when detached) |
| `worktree` | worktree directory name, only for linked `git worktree`s |
| `purpose` | free text from `/mail purpose "<text>"`, persisted by the daemon across restarts |

`repo@branch` shows on every `/mail agents` row; `purpose` on `/mail agents -v`.
`/mail hello <to|all>` sends the card as ordinary mail (subject
`hello from <name>`) — nothing is auto-sent, so introduce yourself when it
helps. Only identifiers travel: never absolute paths, hostnames, or user names.

## Herdr integration (optional)

Inside a [Herdr](https://github.com/can1357/herdr) pane (`HERDR_ENV=1` and
`HERDR_PANE_ID` set), `/mail name arthur` also runs
`herdr agent rename <pane> arthur`, so the pane agent carries the same name
peers use to mail you; `/mail name -` clears it again. The mirror is one-way
(mail → Herdr), re-applied on session start (Herdr forgets pane names when the
occupant exits), and only ever clears a pane name this extension set.

Outside Herdr nothing happens — no binary lookup, no spawn. Set
`OMP_MAIL_HERDR=0` to disable the mirror inside Herdr too. A failed rename
shows a warning and keeps the mail name.

## Teach your agents to use it

`skills/omp-mail/SKILL.md` teaches the model the mail channel: reply by mail
when a task arrived by mail, reply in the TUI when driven directly, how to
address peers, and broadcast etiquette. It ships bundled with the plugin
(marketplace/link/npm installs discover it automatically). For raw file
installs, copy it alongside:

```sh
cp -r skills/omp-mail ~/.omp/agent/skills/
```

## Layout

```
daemon.mjs          mailbox daemon (Node, no deps)
omp-mail.ts         omp extension (tools + events + /mail command)
skills/omp-mail/    SKILL.md — agent-to-agent mail etiquette
test/               node:test suites; `npm test`
```

## Status

Working prototype. Known edges: content-derived slugs update only when OMP
generates a session title (mail-driven sessions may keep the cwd fallback);
extension async jobs are still gated by core (#8322). MIT.
