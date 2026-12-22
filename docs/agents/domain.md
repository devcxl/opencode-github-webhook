# Domain Docs

How the engineering skills should consume this repo's domain documentation when exploring the codebase.

## Before exploring, read these

- **`CONTEXT.md`** at the repo root, or
- **`CONTEXT-MAP.md`** at the repo root if it exists: it points at one `CONTEXT.md` per context. Read each one relevant to the topic.
- **`docs/adr/`**: read ADRs that touch the area you are about to work in.

If any of these files do not exist, **proceed silently**. Don't flag their absence; don't suggest creating them upfront. The `/domain-modeling` skill creates them lazily when terms or decisions actually get resolved.

## This repo's layout (single-context)

```
/
├── docs/
│   ├── design.md            ← architecture baseline + domain vocabulary + constraints
│   ├── adr/                 ← decisions (0001 single-process plugin host, 0004 forward channel, 0005 log file)
│   └── guides/              ← usage manual
└── src/
```

There is no `CONTEXT.md` yet. Until one exists, **the domain vocabulary source is `docs/design.md`**: it defines webhook, delivery, ingest, queue, prompt, target session, receiver, and forward channel. Use those terms in issue titles, test names and proposals instead of inventing synonyms.

## Use the glossary's vocabulary

When your output names a domain concept (in an issue title, a refactor proposal, a hypothesis, a test name), use the term as defined in the glossary. Don't drift to synonyms the glossary explicitly avoids.

If the concept you need isn't in the glossary yet, that's a signal: either you're inventing language the project doesn't use (reconsider) or there's a real gap (note it for `/domain-modeling`).

## Flag ADR conflicts

If your output contradicts an existing ADR, surface it explicitly rather than silently overriding:

> _Contradicts ADR-0007 (event-sourced orders), but worth reopening because…_
