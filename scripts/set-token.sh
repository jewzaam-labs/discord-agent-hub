#!/bin/sh
# Stores the hub's Discord bot token in ${XDG_CONFIG_HOME:-~/.config}/discord-agent-hub/secrets.env (mode 600).
# Run it yourself; it prompts with hidden input. The token is never printed.
#   sh scripts/set-token.sh
set -eu
dir="${XDG_CONFIG_HOME:-$HOME/.config}/discord-agent-hub"
umask 077
mkdir -p "$dir"
printf 'Paste the Discord BOT token (input hidden): '
trap 'stty echo 2>/dev/null' EXIT INT TERM  # restore echo if interrupted
stty -echo; IFS= read -r tok; stty echo; printf '\n'
case "$tok" in
  *.*.*) ;;
  *) echo 'That does not look like a Discord bot token (three dot-separated parts). Nothing written.' >&2; exit 1 ;;
esac
printf 'DISCORD_BOT_TOKEN=%s\n' "$tok" > "$dir/secrets.env"
chmod 600 "$dir/secrets.env"
echo "Saved to $dir/secrets.env (mode 600). The token was not printed."
