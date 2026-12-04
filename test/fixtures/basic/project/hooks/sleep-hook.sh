#!/bin/sh
name=$1
delay=$2
start=$(perl -MTime::HiRes=time -e 'printf "%d", time() * 1000')
input=$(cat)
sleep "$delay"
end=$(perl -MTime::HiRes=time -e 'printf "%d", time() * 1000')
directory=${CC_STARTUP_SENTINEL_DIR:-/tmp/cc-startup-fixture-sentinels}
mkdir -p "$directory"
printf '{"start":%s,"end":%s}\n' "$start" "$end" > "$directory/$name.json"
printf '%s' "$input" > "$directory/$name.input"
printf '%s' "$CLAUDE_PROJECT_DIR" > "$directory/$name.projectdir"
if [ "$name" = "mid" ]; then
  printf '%s\n' '{"hookSpecificOutput":{"additionalContext":"mid hook context"}}'
else
  printf '%s hook context\n' "$name"
fi
