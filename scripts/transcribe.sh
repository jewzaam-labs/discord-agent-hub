#!/bin/sh
# Transcribes one audio file, or a folder of parts (NNNN.webm|ogg|mp4|m4a|wav|mp3), as ONE
# recording with local-transcribe. Prints only the transcript on stdout; errors go to stderr with exit 1.
#   sh transcribe.sh --path /path/voice.ogg|/path/recording-dir [--timeout 3600]
# Needs ffmpeg and local-transcribe on PATH. Config: ~/.config/local-transcribe-config.json, else $XDG_CONFIG_HOME/local-transcribe/config.json.
set -u
path='' timeout_sec=3600
while [ $# -gt 0 ]; do
  case $1 in
    --path) path=${2-}; shift 2 || break ;;
    --timeout) timeout_sec=${2-}; shift 2 || break ;;
    *) echo "unknown argument: $1" >&2; exit 1 ;;
  esac
done
fail() { echo "$1" >&2; exit 1; }
[ -n "$path" ] || fail 'usage: transcribe.sh --path <file|dir> [--timeout <sec>]'
[ -e "$path" ] || fail "not found: $path"
command -v ffmpeg >/dev/null 2>&1 || fail 'ffmpeg not found'
command -v local-transcribe >/dev/null 2>&1 || fail 'local-transcribe not found'
tmp=$(mktemp -d "${TMPDIR:-/tmp}/hub-transcribe.XXXXXX") || fail 'cannot create temp dir'
trap 'rm -rf "$tmp"' EXIT INT TERM
# The last non-empty stderr line is the actual error (python prints warnings and a traceback first).
last_line() { grep -v '^[[:space:]]*$' "$1" | tail -n 1; }

wav=$tmp/a.wav
if [ -d "$path" ]; then
  : > "$tmp/list.txt"
  for f in "$path"/*; do
    case ${f##*/} in
      [0-9][0-9][0-9][0-9].webm|[0-9][0-9][0-9][0-9].ogg|[0-9][0-9][0-9][0-9].mp4|[0-9][0-9][0-9][0-9].m4a|[0-9][0-9][0-9][0-9].wav|[0-9][0-9][0-9][0-9].mp3)
        [ -f "$f" ] || continue
        printf "file '%s'\n" "$(printf %s "$(cd "$(dirname "$f")" && pwd)/${f##*/}" | sed "s/'/'\\''/g")" >> "$tmp/list.txt" ;;
    esac
  done
  [ -s "$tmp/list.txt" ] || fail 'no audio parts in folder'
  set -- -f concat -safe 0 -i "$tmp/list.txt"
else
  set -- -i "$path"
fi
timeout 1800 ffmpeg -y -loglevel error "$@" -ar 16000 -ac 1 -c:a pcm_s16le "$wav" 2> "$tmp/ffmpeg.err" < /dev/null
code=$?
[ $code -eq 124 ] && fail 'ffmpeg timed out after 1800 s'
[ $code -eq 0 ] || fail "ffmpeg failed (exit $code): $(last_line "$tmp/ffmpeg.err")"
[ -f "$wav" ] || fail 'ffmpeg produced no audio (unsupported or empty input)'

set -- transcribe "$wav" --quiet
for c in "$HOME/.config/local-transcribe-config.json" "${XDG_CONFIG_HOME:-$HOME/.config}/local-transcribe/config.json"; do
  if [ -f "$c" ]; then set -- "$@" --config "$c"; break; fi
done
timeout "$timeout_sec" local-transcribe "$@" > "$tmp/t.out" 2> "$tmp/t.err" < /dev/null
code=$?
[ $code -eq 124 ] && fail "transcribe timed out after $timeout_sec s"
[ $code -eq 0 ] || fail "local-transcribe failed (exit $code): $(last_line "$tmp/t.err")"
grep -q '\[BEGIN[^]]*\]' "$tmp/t.out" && grep -q '\[END\]' "$tmp/t.out" || fail 'local-transcribe printed no [BEGIN]..[END] transcript'
# Text between the first [BEGIN...] and the next [END], whitespace collapsed to single spaces.
text=$(tr '\r\n' '  ' < "$tmp/t.out" | sed -e 's/^[^[]*\[BEGIN[^]]*\]//' -e 's/\[END\].*$//' -e 's/[[:space:]][[:space:]]*/ /g' -e 's/^ //' -e 's/ $//')
[ -z "$text" ] || printf '%s\n' "$text"
