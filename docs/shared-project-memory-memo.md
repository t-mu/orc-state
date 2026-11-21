# Shared project memory discussion memo

Date: 2026-11-21

Status: discussion only. No storage provider or implementation has been selected.

The goal is to make knowledge from orc tasks useful to later sessions, across
Claude, Codex and Gemini, and accessible from different machines. The desired
experience is a worker retrospective after each task, saved somewhere durable,
with relevant lessons retrieved when subsequent work starts.

## Reference workflow

A colleague runs a worker retrospective after each task. The worker records notes
and a summary, then publishes an artifact to the Claude portal for reuse by other
Claude sessions. This is the motivating workflow; its exact automation has not
been inspected.

Private Claude artifacts require authorized access. Claude Code can read an
artifact by URL when the account has access, including from a different session.
A possible bridge would let another provider ask an authenticated Claude Code
session to retrieve the content and return it. That would retain a dependency on
Claude access and execution, and has not been prototyped. Artifacts are off by
default in scripted `claude -p` and Agent SDK contexts. Public publication and
export provide other access paths when available.

Source: [Claude Code artifact access and requirements](https://code.claude.com/docs/en/artifacts).

## Current orc behavior

| Capability | Current behavior |
|---|---|
| Provider access | Workers use the common orc CLI; masters have MCP memory tools. |
| Storage | Project-local `memory.db` in the external state directory, using SQLite WAL and FTS5. |
| Worker learning | Bootstrap optionally asks workers to record significant patterns, errors and decisions during implementation. |
| Completion summary | Automatic memory says the task completed, naming its task, worker and run. Completion commands do not require a substantive written report. |
| Failure capture | Automatic memory includes the reported failure reason. |
| Other capture | Review findings and master answers to worker input requests enter memory. Current CLI and MCP responses share that recording path. |
| Retrieval | Workers are instructed to load feature-specific memory during exploration; masters load memory at startup. Worker memory loading is non-fatal. |
| Search and wake-up | Keyword search uses FTS5. Wake-up selects by importance and recency, optionally filtered by feature, within a size budget. |
| Sharing | No built-in remote synchronization or shared memory export/import workflow. |

Implementation references: [worker bootstrap](../templates/worker-bootstrap-v2.txt),
[memory store](../lib/memoryStore.ts), [coordinator](../coordinator.ts),
[worker lifecycle](../lib/workerLifecycle.ts), and
[operator mutations](../lib/operatorMutations.ts). The older CLI-only statement
about input-response memory in [memory.md](./memory.md) is stale.

The existing interfaces provide a foundation. Missing pieces are consistent
retrospectives, useful completion reports, shared persistence, and reliable
selection of relevant lessons for a new task. Availability alone does not ensure
that a later session retrieves or applies the knowledge.

## Proposed learning workflow

While the worker still has its task context, capture:

1. What changed, what was verified, and what remains unresolved.
2. Surprises, failed approaches and avoidable wasted effort.
3. Specific knowledge useful to future workers.
4. Evidence and uncertainty, linked to the task, run and relevant commits.

Preserve a full task report separately from the small number of reusable lessons
selected for search and startup context. Allow an explicit “no new reusable
lesson” outcome. Failed attempts can produce valuable lessons too; record their
outcome rather than presenting every worker conclusion or review finding as an
established project fact.

Capture before session teardown, and associate the report with the eventual merge
or failure outcome. Exact lifecycle gates remain undecided.

## Shared storage options

| Option | Possible arrangement | Main tradeoff |
|---|---|---|
| Google Drive and Docs | One project folder, one retrospective document per task, and an index of durable lessons. | Familiar browser editing; requires API/CLI authentication and conventions for organization and retrieval. |
| Notion | Project pages or a database holding reports, lessons, tags and task references. | Structured knowledge library; each client or shared integration needs authorized access. |
| GitHub | Reports attached to issues or stored in a dedicated knowledge repository. | Close links to commits and PRs; choose how to keep memory distinct from actionable backlog work. |
| Git-backed text in the project | Versioned Markdown or structured records indexed locally by orc. | Reviewable and offline-friendly; sharing follows push/pull and branches. |

Google Drive supports searching by content, metadata and parent folder. The
[`gws` CLI](https://github.com/googleworkspace/cli) offers Drive/Docs operations,
structured output and desktop/headless authentication. It is under the Google
Workspace GitHub organization but explicitly is not an officially supported
Google product. Its suitability for this workflow still needs testing.

Notion provides a hosted MCP interface for searching, creating and editing pages.
GitHub provides browser, CLI and API access to issues and related content.

Sources: [Drive search](https://developers.google.com/workspace/drive/api/guides/search-files),
[Notion MCP](https://developers.notion.com/guides/mcp/overview),
[GitHub issues](https://docs.github.com/en/issues/tracking-your-work-with-issues/learning-about-issues/about-issues).

## Project setup and local storage

The repository could carry the storage choice, destination folder/page/repository
identifier, retrospective format and retrieval instructions. Credentials belong
in machine or sandbox configuration; cloning the project does not grant access.
Isolagent would need the tool and credentials supplied to each sandbox.

A common CLI fits current workers because their bootstrap uses CLI commands
rather than MCP. Masters could use MCP backed by the same operations. Neither
path needs another model merely to retrieve stored text.

Keep SQLite useful for local search and caching. Committing a live SQLite file
would introduce binary merge conflicts and WAL snapshot concerns. Text records
are a better Git source format if Git is selected. A remote store would need a
defined synchronization relationship with local memory, including edits and
deletions. Existing pruning of local memories must not silently delete durable
shared knowledge.

## Questions for the next discussion

- Is immediate sharing required, or is Git push/pull sufficient?
- Is Google Drive already the preferred workspace, or would Notion fit better?
- Should all retrospectives be shared, or only selected durable lessons?
- What should be loaded automatically, and what should remain searchable on demand?
- How should corrections, superseded lessons and offline writes behave?

Google Drive is a plausible first option if it is already in use. Notion is a
plausible alternative for a more structured library. Implementation remains
deferred pending further discussion.
