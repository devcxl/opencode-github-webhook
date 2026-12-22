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

## Seed vocabulary

The default label strings are used as-is. `/triage` applies them; it does not create them, so they exist in the repository up front (`bug`, `enhancement`, `needs-triage` were already present, and `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix` were added when this file was written).
