export const TOOLS = [
  {
    name: 'get_project_config',
    description: 'Read effective settings for this project, including worker_pool.max_workers and worker_pool.provider. Omit key to list all settings.',
    inputSchema: {
      type: 'object',
      properties: { key: { type: 'string' } },
      additionalProperties: false,
    },
  },
  {
    name: 'set_project_config',
    description: 'Set one project setting, like orc project config set. Master only; cannot change global settings. Worker count is read each tick; provider, model and execution-mode changes affect later launches, and coordinator startup settings require restart_coordinator.',
    inputSchema: {
      type: 'object',
      required: ['key', 'value'],
      properties: {
        key: { type: 'string', description: 'Supported project setting, such as worker_pool.max_workers or worker_pool.provider.' },
        value: { type: ['string', 'number', 'null'] },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'list_tasks',
    description: 'List backlog tasks (summary view: ref, title, status, feature_ref, task_type, priority, owner, depends_on). By default excludes terminal tasks — pass status="done" or "cancelled" to retrieve them. Use get_task(ref) for full detail including description and acceptance_criteria.',
    inputSchema: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          enum: ['todo', 'claimed', 'in_progress', 'done', 'blocked', 'cancelled'],
          description: 'Filter by task status',
        },
        feature: {
          type: 'string',
          description: 'Filter by feature ref (e.g. "project")',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'list_agents',
    description: 'List registered agents. Optionally filter by role. Dead agents are omitted unless include_dead=true.',
    inputSchema: {
      type: 'object',
      properties: {
        role: {
          type: 'string',
          enum: ['worker', 'reviewer', 'master', 'scout'],
          description: 'Filter by agent role',
        },
        include_dead: {
          type: 'boolean',
          description: 'Include agents with status=dead (default: false)',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'list_runs',
    description: 'List live runs (claimed or in_progress) as { runs } (same as orc runs --json). Each row: run_id, task_ref, agent_id, state, phase, age_seconds, idle_seconds, stalled; a run waiting for input also carries question, request_id, waiting_seconds. state "stalled" keeps runs idle for stale_after_ms with no input wait and no tool call running; "waiting_input" keeps runs waiting for an input response. Use get_run(run_id) for one run.',
    inputSchema: {
      type: 'object',
      properties: {
        state: {
          type: 'string',
          enum: ['active', 'stalled', 'waiting_input'],
          description: 'Which runs to list. Default: active (all live runs)',
        },
        stale_after_ms: {
          type: 'integer',
          minimum: 0,
          description: 'Inactivity threshold behind stalled, in ms. Default: 600000 (10 min)',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_task',
    description: 'Get a single task by ref. An unknown ref returns { error: "not_found", task_ref } as a tool error.',
    inputSchema: {
      type: 'object',
      required: ['task_ref'],
      properties: {
        task_ref: {
          type: 'string',
          description: 'Full task ref, e.g. "project/feat-login"',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_status',
    description: 'Return compact aggregate status (agents, task counts, active tasks, last_notification_seq, stalled runs, project). An active task with a running claim carries current_activity: {text, source: note|todo|tool, ts} or null. An agent with a session carries its capabilities {resume, conversation_id, attach, terminal_input, readiness_hook, can_be_master}.',
    inputSchema: {
      type: 'object',
      properties: {
        include_done_count: {
          type: 'boolean',
          description: 'Include terminal task counts, including done/cancelled (default: false)',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_agent_workview',
    description: 'Return a compact actionable work summary for one agent; active_run.current_activity says what the worker is doing ({text, source: note|todo|tool, ts} or null). An unknown agent returns { error: "not_found", agent_id } and a scout { error: "scout", agent_id } (read it with get_scout_report) as a tool error.',
    inputSchema: {
      type: 'object',
      required: ['agent_id'],
      properties: {
        agent_id: {
          type: 'string',
          description: 'Agent to inspect',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'create_task',
    description: 'Register a task. It is stored only in project SQLite (revision 1) and may carry body_markdown, description, acceptance_criteria and depends_on; no Markdown file is needed.',
    inputSchema: {
      type: 'object',
      required: ['title'],
      properties: {
        feature: {
          type: 'string',
          description: 'Feature ref. Inferred from a full ref when omitted; otherwise defaults to "general".',
        },
        title: { type: 'string', description: 'Task title; defaults to the body heading.' },
        ref: { type: 'string', description: 'Task slug or full feature/slug ref. A full ref must match feature when both are supplied.' },
        body_markdown: { type: 'string', description: 'Full Markdown instructions delivered to the worker.' },
        description: { type: 'string' },
        acceptance_criteria: { type: 'array', items: { type: 'string' }, description: 'Parsed from body_markdown when omitted.' },
        depends_on: { type: 'array', items: { type: 'string' }, description: 'Refs that must be done first.' },
        review_level: { type: 'string', enum: ['none', 'light', 'full'] },
        merge_strategy: { type: 'string', enum: ['direct', 'pr'] },
        task_type: {
          type: 'string',
          enum: ['implementation', 'refactor'],
          description: 'Default: implementation',
        },
        priority: {
          type: 'string',
          enum: ['low', 'normal', 'high', 'critical'],
          description: 'Default: normal',
        },
        required_provider: {
          type: 'string',
          enum: ['codex', 'claude', 'gemini'],
          description: 'Restrict dispatch to agents of this provider. Omit for any provider.',
        },
        owner: { type: 'string', description: 'Pre-assign to agent_id' },
        model: {
          type: ['string', 'null'],
          description: 'Model override for the worker session. Omit to use pool default.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'update_task',
    description: 'Update an existing task. Every accepted edit becomes a new immutable spec revision and expected_revision (from get_task spec_revision) is required; a stale value fails instead of overwriting. Status is never editable.',
    inputSchema: {
      type: 'object',
      required: ['task_ref', 'expected_revision'],
      properties: {
        task_ref: {
          type: 'string',
          description: 'Full task ref, e.g. "orch/task-101-foo"',
        },
        priority: {
          type: 'string',
          enum: ['low', 'normal', 'high', 'critical'],
          description: 'Replacement priority',
        },
        required_provider: {
          type: ['string', 'null'],
          enum: ['codex', 'claude', 'gemini', null],
          description: 'Set or clear the provider restriction. Pass null to remove.',
        },
        model: {
          type: ['string', 'null'],
          description: 'Model override for the worker session. Pass null to clear.',
        },
        expected_revision: { type: 'integer', minimum: 1, description: 'Required: the spec_revision this edit is based on.' },
        title: { type: 'string' },
        body_markdown: { type: 'string', description: 'Replacement Markdown instructions.' },
        description: { type: ['string', 'null'] },
        acceptance_criteria: { type: 'array', items: { type: 'string' } },
        depends_on: { type: ['array', 'null'], items: { type: 'string' } },
        review_level: { type: ['string', 'null'], enum: ['none', 'light', 'full', null] },
        merge_strategy: { type: ['string', 'null'], enum: ['direct', 'pr', null] },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'delegate_task',
    description: 'Assign a task to a worker. Auto-selects if target_agent_id omitted.',
    inputSchema: {
      type: 'object',
      required: ['task_ref'],
      properties: {
        task_ref: {
          type: 'string',
          description: 'Full task ref, e.g. "project/feat-login"',
        },
        target_agent_id: {
          type: 'string',
          description: 'Agent to assign to; auto-selects if omitted',
        },
        task_type: {
          type: 'string',
          enum: ['implementation', 'refactor'],
          description: 'Default: implementation',
        },
        note: {
          type: 'string',
          description: 'Optional note for delegation context',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_scout_report',
    description: 'Read a scout\'s SCOUT_REPORT. status is reported (report holds the block), running (keep polling), truncated (the report was too long to read back; ask a narrower question) or ended (the session ended without a report). launched_at is the scout\'s registration time. Poll every ~10 s; give up after ~5 minutes and call remove_scout.',
    inputSchema: {
      type: 'object',
      required: ['agent_id'],
      properties: { agent_id: { type: 'string', description: 'The scout id request_scout returned, e.g. scout-1' } },
      additionalProperties: false,
    },
  },
  {
    name: 'remove_scout',
    description: 'Stop a scout\'s session and remove its registration. Call it once the report is read or the scout timed out. Refuses any agent that is not a scout; a scout that is already gone returns { removed: false, reason: "not_found" }.',
    inputSchema: {
      type: 'object',
      required: ['agent_id'],
      properties: { agent_id: { type: 'string', description: 'The scout id, e.g. scout-1' } },
      additionalProperties: false,
    },
  },
  {
    name: 'request_scout',
    description: 'Launch an on-demand investigation-only scout session. Scouts inspect code, logs, git history, runtime state, and optionally the web, then report findings without editing files or mutating orchestrator state. Returns { agent_id } at once; the coordinator launches, briefs and supervises the scout: a scout_launched or scout_launch_failed event (query_events) says how it went, and get_scout_report is `ended` if the launch failed. Needs a running coordinator: without one it fails with "coordinator not running; restart_coordinator first".',
    inputSchema: {
      type: 'object',
      required: ['objective'],
      properties: {
        objective: {
          type: 'string',
          description: 'Investigation brief for the scout',
        },
        provider: {
          type: 'string',
          enum: ['codex', 'claude', 'gemini'],
          description: 'Provider for the scout session. Defaults to the requesting master provider.',
        },
        run_id: {
          type: 'string',
          description: 'Optional linked run id to investigate',
        },
        task_ref: {
          type: 'string',
          description: 'Optional linked task ref to investigate',
        },
        scope_paths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional file or directory paths the scout should prioritize',
        },
        use_web: {
          type: 'boolean',
          description: 'Whether the scout may use web research if the provider/session supports it',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'cancel_task',
    description: 'Cancel a task regardless of current non-terminal state. The task becomes cancelled. Active runs are cancelled and removed. A done or cancelled task returns { error: "already_terminal", task_ref, status } as a tool error.',
    inputSchema: {
      type: 'object',
      required: ['task_ref'],
      properties: {
        task_ref: {
          type: 'string',
          description: 'Full task ref, e.g. "project/feat-login"',
        },
        reason: {
          type: 'string',
          description: 'Optional cancellation reason',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'respond_input',
    description: 'Respond to a worker input request for a specific run/agent pair. Records the question and answer in decisions/master-input memory, like the CLI.',
    inputSchema: {
      type: 'object',
      required: ['run_id', 'agent_id', 'response'],
      properties: {
        run_id: {
          type: 'string',
          description: 'Run waiting for input',
        },
        agent_id: {
          type: 'string',
          description: 'Worker agent waiting for input',
        },
        response: {
          type: 'string',
          description: 'Response text to send back to the waiting worker',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_run',
    description: 'Get full details for a specific run by run_id. Returns claim object merged with task_title and worktree_path. An unknown run returns { error: "not_found", run_id } as a tool error.',
    inputSchema: {
      type: 'object',
      required: ['run_id'],
      properties: {
        run_id: {
          type: 'string',
          description: 'Run ID to look up',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'query_events',
    description: 'Read the event log, one page at a time. Returns { events, last_seq, has_more } (same as orc events --json). With after_seq: the oldest `limit` matching events after it, ascending; pass last_seq back as after_seq to page forward without gaps; has_more means more follow. Without after_seq: the newest `limit` matching events (ascending), last_seq = the newest matching seq, has_more means older ones exist. Events are compact (no event_id, actor_type, actor_id; input_response without the repeated question) unless verbose is true. To poll notifications, start from get_status.last_notification_seq and call with notifications_only: true, after_seq: <cursor>.',
    inputSchema: {
      type: 'object',
      properties: {
        run_id: { type: 'string', description: 'Filter by run_id' },
        agent_id: { type: 'string', description: 'Filter by agent_id' },
        task_ref: { type: 'string', description: 'Filter by task_ref' },
        event_type: { type: 'string', description: 'Filter by event type' },
        notifications_only: {
          type: 'boolean',
          description: 'Only notification-class events: run_finished, run_failed, run_cancelled, claim_expired, worker_needs_attention, input_requested, input_response, task_dispatch_blocked, dispatch_stalled',
        },
        after_seq: { type: 'integer', minimum: 0, description: 'Cursor: return events with seq > after_seq, oldest first' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Events per page (default 25, max 100)' },
        fts_query: { type: 'string', description: 'Full-text search query (FTS5 syntax) over event payloads' },
        verbose: { type: 'boolean', description: 'Return the full event shape (event_id, actor_type, actor_id, full input_response payload)' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'reset_task',
    description: 'Reset a task to todo status, cancelling any active claims. Same logic as orc task-reset.',
    inputSchema: {
      type: 'object',
      required: ['task_ref'],
      properties: {
        task_ref: {
          type: 'string',
          description: 'Full task ref to reset',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'unblock_task',
    description: 'Move a blocked task back to todo so the coordinator can dispatch it again. Same logic as orc task-unblock. Returns { unblocked: true, task_ref }; a task that is not blocked is a tool error.',
    inputSchema: {
      type: 'object',
      required: ['task_ref'],
      properties: {
        task_ref: { type: 'string', description: 'Full task ref to unblock' },
        reason: { type: 'string', description: 'Optional reason, recorded on the transition' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'close_run',
    description: 'Close a run whose work was merged by hand (docs/recovery.md, Finalization Failure): its task is done or its branch is merged into main. Records the claim done, emits run_finished { closed_by, reason, manual: true } and, when the branch is merged, marks the task done and removes the run worktree and branch. Same logic as orc run-close. worktree_cleaned: false means the claim is closed but the worktree and branch remain (check list_worktrees). A run whose task is not done and whose branch is not merged (a squash, rebase or fast-forward merge does not count) is a tool error: if its work reached main, have the operator run orc task-mark-done, then close_run; otherwise requeue it with reset_task.',
    inputSchema: {
      type: 'object',
      required: ['run_id'],
      properties: {
        run_id: { type: 'string', description: 'Run id of the claim to close' },
        reason: { type: 'string', description: 'Optional reason, recorded on the run_finished event' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'restart_coordinator',
    description: 'Restart the coordinator (e.g. after npm run build): stops the running one and starts a new, detached one that outlives this MCP server; with none running it just starts one. Tasks, claims, agents, worktrees and worker sessions are left alone; the new coordinator adopts live worker sessions. Same as orc coordinator restart --json: returns { action: "restart", changed, running, pid, version, socket, started_at, stale, previous_pid }. A coordinator that does not stop or does not come up is a tool error.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'list_worktrees',
    description: 'List all registered run worktrees with agent, task, and path information.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'doctor',
    description: 'Run the orc doctor health checks. Returns { ok, checks: [{ name, ok, detail }] }, one line of detail per check; ok matches orc doctor\'s exit code.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'terminal_snapshot',
    description: 'Read-only look at a run\'s provider terminal: the last `lines` lines of the screen as plain text (ANSI stripped), like orc terminal provider <run_id> --once. Never takes the input lease or sends keys. Returns { run_id, lines, screen }; an unknown run returns { error: "not_found", run_id }; a run with no live session or with an app: session is a tool error. Needs a running coordinator.',
    inputSchema: {
      type: 'object',
      required: ['run_id'],
      properties: {
        run_id: { type: 'string', description: 'Run to look at' },
        lines: { type: 'integer', minimum: 1, maximum: 200, description: 'Lines from the bottom of the screen. Default 40, max 200' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'memory_wake_up',
    description: 'Load essential memories for context. Returns formatted wake-up text grouped by wing/room.',
    inputSchema: {
      type: 'object',
      properties: {
        wing: {
          type: 'string',
          description: 'Filter to a specific wing (default: all wings)',
        },
        tokenBudget: {
          type: 'number',
          description: 'Approximate token budget for output (default: 800)',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'memory_search',
    description: 'Search or browse memory drawers; returns { results }. With query: full-text search (FTS5), ranked snippets. Without query: browse the drawers of wing (and room) as full drawers.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'FTS5 search query. Omit to browse wing/room',
        },
        wing: {
          type: 'string',
          description: 'Filter results to a specific wing (required without query)',
        },
        room: {
          type: 'string',
          description: 'Filter results to a specific room',
        },
        limit: {
          type: 'number',
          description: 'Maximum number of results to return (search default: 10; browse default: all)',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'memory_store',
    description: 'Store a memory in a drawer and return its ID. Duplicate content (by hash) returns the existing ID.',
    inputSchema: {
      type: 'object',
      required: ['content'],
      properties: {
        content: {
          type: 'string',
          description: 'Content to store',
        },
        wing: {
          type: 'string',
          description: 'Wing to store in (default: general)',
        },
        hall: {
          type: 'string',
          description: 'Hall to store in (default: default)',
        },
        room: {
          type: 'string',
          description: 'Room to store in (default: default)',
        },
        importance: {
          type: 'number',
          description: 'Importance score 1-10 (default: 5)',
        },
        sourceType: {
          type: 'string',
          description: 'Source type (e.g. agent, human)',
        },
        sourceRef: {
          type: 'string',
          description: 'Source reference identifier',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'memory_status',
    description: 'Return memory statistics: total drawers, distinct wings/rooms, oldest/newest memory, and DB size.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
];
