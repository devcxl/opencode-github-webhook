# Domain Docs

How the engineering skills should consume this repo's domain documentation when exploring the codebase.

## Before exploring, read these

- **`CONTEXT.md`** at the repo root, or
- **`CONTEXT-MAP.md`** at the repo root if it exists: it points at one `CONTEXT.md` per context. Read each one relevant to the topic.
- **`docs/adr/`**: read ADRs that touch the area you are about to work in. In multi-context repos, also check `src/<context>/docs/adr/` for context-scoped decisions.

If any of these files do not exist, **proceed silently**. Don't flag their absence; don't suggest creating them upfront. The `/domain-modeling` skill creates them lazily when terms or decisions actually get resolved.

## This repo's layout (single-context)

```
/
├── docs/
│   ├── design.md            ← architecture baseline + domain vocabulary + constraints
│   ├── adr/                 ← decisions (0001 single-process plugin host, 0002 AI proposes/code executes, 0003 worktree per job, 0004 forward channel as second ingress)
│   ├── research/            ← fact base: measured behaviour of opencode v2 and GitHub, with evidence grades
│   └── guides/              ← acceptance records: what was actually verified, and how to reproduce it
└── src/
```

There is no `CONTEXT.md` yet. Until one exists, **the domain vocabulary source is `docs/design.md`**: it defines delivery, job, worktree, session, agent, receiver, worker, reconcile, guardrail, output contract, dry run, and the `ready` label semantics. Use those terms in issue titles, test names and proposals instead of inventing synonyms.

## Use the glossary's vocabulary

When your output names a domain concept (in an issue title, a refactor proposal, a hypothesis, a test name), use the term as defined in the glossary. Don't drift to synonyms the glossary explicitly avoids.

If the concept you need isn't in the glossary yet, that's a signal: either you're inventing language the project doesn't use (reconsider) or there's a real gap (note it for `/domain-modeling`).

## Evidence discipline of this repo

Behaviour claims here are graded, not assumed:

- `docs/research/` marks each claim as verified fact / official documentation / inference / unverified, with the measurement attached.
- `docs/guides/*-acceptance.md` records what was observed on a real run (command, output, conclusion) — and notes when evidence lived in `/tmp` and therefore expired.
- Changing a documented behaviour without re-measuring it is a regression in documentation quality, not just in code.

## Flag ADR conflicts

If your output contradicts an existing ADR, surface it explicitly rather than silently overriding:

> _Contradicts ADR-0007 (event-sourced orders), but worth reopening because…_
