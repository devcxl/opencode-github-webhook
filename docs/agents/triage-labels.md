# Triage Labels

The skills speak in terms of five canonical triage roles. This file maps those roles to the actual label strings used in this repo's issue tracker.

## State roles

| Default label     | Label in our tracker | Meaning                                  |
| ----------------- | -------------------- | ---------------------------------------- |
| `needs-triage`    | `needs-triage`       | Maintainer needs to evaluate this issue  |
| `needs-info`      | `needs-info`         | Waiting on reporter for more information |
| `ready-for-agent` | `ready-for-agent`    | Fully specified, ready for an AFK agent  |
| `ready-for-human` | `ready-for-human`    | Requires human implementation            |
| `wontfix`         | `wontfix`            | Will not be actioned                     |

## Category roles

Used by `/triage` to categorise an issue. Both labels already exist in this repository.

| Default label | Label in our tracker | Meaning                        |
| ------------- | -------------------- | ------------------------------ |
| `bug`         | `bug`                | Something is broken            |
| `enhancement` | `enhancement`        | New feature or improvement      |

## `ready` is not `ready-for-agent`

This repository's own `ready` label means something different and must not be confused with the triage vocabulary:

- **`ready-for-agent`** (triage role): the spec is complete enough for an AFK agent to pick up. Applied by `/to-spec` and `/to-tickets`.
- **`ready`** (product trigger): a maintainer's **authorisation** for *this plugin* to implement the issue automatically — it starts an agent session that opens a draft PR (design §8.1, M3/#9). It is an in-the-loop human approval token, not a backlog marker.

Never apply `ready` to work you merely want an agent to consider; never treat `ready-for-agent` as permission for the plugin to start writing code.

## Seed vocabulary

The default label strings are used as-is. `/triage` applies them; it does not create them, so they exist in the repository up front (`bug`, `enhancement`, `needs-triage` were already present, and `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix` were added when this file was written).
