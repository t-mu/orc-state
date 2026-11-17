#!/bin/sh
# Run after isolagent mounts /work and creates the persistent home directories.
set -eu

for binary in node git tmux orc; do
    if ! command -v "$binary" >/dev/null 2>&1; then
        echo "orc sandbox setup: required tool is missing: $binary" >&2
        exit 1
    fi
done

cd "${ORC_PROJECT_DIR:-/work}"
git rev-parse --show-toplevel >/dev/null

# Select the mounted repository, even when invoked from another orc session.
unset ORC_PROJECT_ID ORC_STATE_DIR
if ! orc project show >/dev/null 2>&1; then
    orc project add .
fi

# Always complete initialization: a previous start may have registered the
# project and failed before init. Preserve its effective provider and limits.
settings="$(orc project config list)"
provider="$(printf '%s' "$settings" | node -e '
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => { input += chunk; });
process.stdin.on("end", () => {
    const settings = JSON.parse(input);
    process.stdout.write(settings.default_provider || process.env.ORC_PROVIDER || "claude");
});
')"
orc init "--provider=$provider"
orc install --global
echo 'orc sandbox setup complete.'
