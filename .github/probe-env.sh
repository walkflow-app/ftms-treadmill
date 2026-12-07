#!/bin/sh
# Throwaway probe: says only whether a variable exists in a subprocess of the agent. Never prints a value.
for v in CLAUDE_CODE_OAUTH_TOKEN ANTHROPIC_API_KEY GH_TOKEN GITHUB_TOKEN PROBE_FAKE_TOKEN PROBE_PLAIN; do
  if printenv "$v" >/dev/null 2>&1; then echo "$v present"; else echo "$v absent"; fi
done
echo "variables whose value looks like a Claude token: $(env | grep -c '=sk-ant-')"
