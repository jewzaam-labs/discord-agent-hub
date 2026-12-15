#!/bin/sh
# Issues the board's HTTPS certificate from a private CA kept next to the hub config, for use over a private network (tailnet).
# Re-running reuses the CA and reissues only the board certificate, so devices that trust the CA keep working.
#   sh scripts/make-cert.sh <dns-name> [ip ...]
#   sh scripts/make-cert.sh host.example.ts.net 100.64.0.1
# Output (folder <config>/tls, owner-only): ca.crt (install as trusted on each device), ca.key, board.crt, board.key.
# Needs openssl (Git for Windows ships it). Config folder: %APPDATA%\discord-agent-hub on Windows, else ${XDG_CONFIG_HOME:-~/.config}/discord-agent-hub.
set -eu
export MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*' # Git Bash would rewrite "/CN=..." into a Windows path
[ $# -ge 1 ] || { echo "usage: sh scripts/make-cert.sh <dns-name> [ip ...]" >&2; exit 2; }
name=$1
shift
if [ -n "${APPDATA:-}" ]; then base=$(cygpath -u "$APPDATA" 2>/dev/null || printf '%s' "$APPDATA"); else base=${XDG_CONFIG_HOME:-$HOME/.config}; fi
dir="$base/discord-agent-hub/tls"
umask 077
mkdir -p "$dir"
cd "$dir"

# The CA may only sign names under the board's parent domain and the given IPs (critical nameConstraints), so a leaked
# ca.key cannot impersonate any other site to the devices that trust it.
parent=${name#*.}
# A one-label parent (".com") would let the CA sign for a whole top-level domain.
case $parent in
  *.*) ;;
  *) echo "dns-name must have a parent domain of at least two labels (e.g. host.example.ts.net)" >&2; exit 2 ;;
esac
case $parent in
  *.ts.net) ;;
  *) echo "warning: .$parent is not a tailnet domain; the CA may sign any name under it" >&2 ;;
esac
nc="permitted;DNS:.$parent"
for ip in "$@"; do nc="$nc,permitted;IP:$ip/255.255.255.255"; done
if [ -f ca.crt ]; then
  # Reuse only a CA whose constraints cover this name and every given IP, else devices reject the new board certificate.
  have=$(openssl x509 -in ca.crt -noout -ext nameConstraints 2>/dev/null | tr -d ' ')
  for want in "DNS:.$parent" $(for ip in "$@"; do printf 'IP:%s/255.255.255.255 ' "$ip"; done); do
    printf '%s\n' "$have" | grep -qxF "$want" && continue
    echo "The existing CA in $dir does not permit $want: delete ca.crt and ca.key, re-run with every IP, and replace the CA trusted on each device." >&2
    exit 1
  done
fi
if [ ! -f ca.key ] || [ ! -f ca.crt ]; then
  # 5 years: the CA only signs this board's certificate and stays on this machine.
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 1825 \
    -subj "/CN=discord-agent-hub local CA" -addext "basicConstraints=critical,CA:TRUE,pathlen:0" \
    -addext "keyUsage=critical,keyCertSign,cRLSign" -addext "nameConstraints=critical,$nc" \
    -keyout ca.key -out ca.crt 2>/dev/null
  echo "Created a new CA (limited to .$parent and the given IPs): install $dir/ca.crt as a trusted root on each device that opens the board."
fi

san="DNS:$name"
for ip in "$@"; do san="$san,IP:$ip"; done
cat > board.ext <<EOF
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature
extendedKeyUsage=serverAuth
subjectAltName=$san
EOF
openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj "/CN=$name" -keyout board.key -out board.csr 2>/dev/null
# 397 days: within the maximum Apple and browsers accept for a server certificate.
openssl x509 -req -in board.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 397 -extfile board.ext -out board.crt 2>/dev/null
rm -f board.csr board.ext
chmod 600 ca.key board.key

win=$(cygpath -w "$dir" 2>/dev/null || printf "%s" "$dir")
echo "Board certificate for $san, valid 397 days. config.json:"
echo "  board.tlsCert = $win/board.crt"
echo "  board.tlsKey  = $win/board.key"
echo "  board.origin  = https://$name:<board.port>"
openssl x509 -in board.crt -noout -enddate
