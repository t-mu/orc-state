# Isolagent sandbox setup

Use isolagent's `orc-state` flavor to run orc and its providers in one VM. The
flavor owns OS packages, provider authentication, networking and persistent
mounts; orc owns project registration and settings. The setup below targets the
flavor in isolagent's `examples/orc-state/` and a repository mounted at `/work`.

## Prepare the flavor once

Edit the flavor you actually build in `flavors_dir` (usually
`~/isolagent-flavors/orc-state`). `isolagent init` copies examples without
overwriting an existing flavor, so changing an example alone does not update it.

1. Add `tmux` to the Dockerfile's apt packages. Orc requires tmux 3.2 or newer.
   Keep Node 24 and the existing native-build tools for `better-sqlite3`.
2. Pin the global orc install in its existing npm command to `orc-state@1.0.0`
   (or the release you want to deploy), instead of bare `orc-state`. Rebuild to
   change that default version.
3. After the image's root-owned global installs, set:

   ```dockerfile
   ENV NPM_CONFIG_PREFIX=/home/orc/.local
   ENV PATH="/home/orc/.local/bin:${PATH}"
   ```

   The existing user-owned `~/.local/bin` directory then receives `npm install -g`
   and `npm link` binaries. Keep it before `/usr/local/bin` on PATH so a deliberate
   per-sandbox override wins over the image's orc.

4. Copy this repository's `docker/isolagent/bootstrap.sh` into the flavor directory
   as `orc-bootstrap.sh`, and add to its Dockerfile:

   ```dockerfile
   COPY --chmod=755 orc-bootstrap.sh /usr/local/bin/orc-bootstrap
   ```

5. Keep the entrypoint's existing `mkdir -p` for persistent provider and orc
   directories. Immediately before `exec "$@"`, add:

   ```sh
   if ! /usr/local/bin/orc-bootstrap; then
       echo 'orc setup failed; fix the error above and rerun orc-bootstrap.' >&2
   fi
   ```

   Setup errors remain visible and the sandbox still opens a recovery shell.
   For an automated job that must refuse an unprepared sandbox, invoke
   `/usr/local/bin/orc-bootstrap` directly instead of wrapping it in `if`.

The bootstrap registers the mounted repository, completes `orc init`, and
installs skills and agents for the configured providers into the user's home.
It uses only public orc commands for state changes. It can be rerun after a
partial failure. Existing effective provider settings and worker limits survive
restarts; `ORC_PROVIDER` seeds only an unset default provider (default `claude`).
`ORC_PROJECT_DIR` can override `/work`. Set these in the image's environment if
you want defaults on every fresh run. Setup starts no coordinator or provider
session and does not change provider permission settings.

## Keep a single persistent data home

The existing flavor links `~/.local/share/orc-state` to
`/home/orc/.agent-state/orc`, and its entrypoint creates that target after the
state mount arrives. Keep that link and leave `ORC_DATA_HOME` unset. An explicit
`ORC_DATA_HOME` overrides the link; pointing it at `~/.agent-state/orc-state`
creates a separate registry that plain commands will not find later.

Some host shares can persist SQLite and JSON files but cannot host Unix sockets.
Orc automatically retries its control socket in a private VM-local directory
when the state filesystem rejects socket creation. The persistent databases and
settings stay on the share; clients and workers find the local socket through
`control.json`. There is no need to move all state to a VM-only data home.

`orc start-session` confirms coordinator startup through its control API, not
just its PID lock. If startup fails, inspect the project's `coordinator.log`
path printed by the command. A worker limit saved through the cockpit remains
in the registry even if restarting the coordinator fails.

If an earlier workaround added `ORC_DATA_HOME="$HOME/.orc-state"` to shell
startup files, preserve that directory before reverting the override. Changing
data homes does not migrate existing tasks, runs, conversations or memory.

If you previously registered projects under that extra location, inspect both
registries with `orc project list` using their respective data homes before
choosing one. Registering `/work` again in the default registry does not migrate
its tasks or runs. Preserve the old data until any needed work is recovered.

Keep isolagent's per-instance state isolation: separate VMs must not share one
live SQLite registry/runtime database over separate virtio-fs mounts. The
flavor's home links should continue to point inside that instance's mounted
state directory.

Global installation currently targets `~/.claude` and `~/.codex`; keep the
flavor's symlinks from those paths to its persistent provider directories.
`CLAUDE_CONFIG_DIR` alone does not change `orc install`'s destination. Gemini
can run as a provider, but has no skills/agents installation target.

## Build and check a fresh sandbox

On the host:

```sh
isolagent build ~/isolagent-flavors/orc-state
cd /path/to/project
isolagent run --flavor orc-state --mem 8192
```

In the sandbox:

```sh
command -v orc
orc --version
tmux -V
orc project show
orc project config list
orc doctor
```

Authenticate the providers you use inside the VM, then run `orc start-session`.
The flavor's egress rules must allow those providers and, for runtime npm
installs, `registry.npmjs.org` (already present in the inspected example).
Provider credentials and host-specific hook paths are separate from project
setup; copying a macOS hook command into Linux does not make its executable
available there.

## Develop orc inside its own sandbox

Use the image's pinned release for ordinary projects. To run the mounted orc
checkout deliberately:

```sh
cd /work
npm ci
npm run build
npm link
command -v orc
orc --version
orc-bootstrap
```

Build before linking: the CLI points to `dist/cli/orc.js`. The asset copy step
uses Node's filtered copy path for compatibility with virtio-fs. Linking the
checkout does not require adding `orc-state` as its own npm dependency.
Do not share `node_modules` between the macOS host and Linux VM: esbuild and
`better-sqlite3` contain platform-specific binaries. Reinstall with `npm ci`
when switching environments, or use separate checkouts.

For a temporary published-version override, run
`npm install -g orc-state@<exact-version>`, then `orc-bootstrap`. The override
lives in the user prefix; pin the image release for a default on fresh VMs.
