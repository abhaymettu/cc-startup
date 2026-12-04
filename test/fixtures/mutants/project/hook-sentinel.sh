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
printf '%s hook output\n' "$name"
