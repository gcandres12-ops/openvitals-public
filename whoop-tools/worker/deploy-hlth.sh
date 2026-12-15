#!/usr/bin/env bash
# Deploy (or run locally) the Vitals site for an Apple Health tracker, on ITS OWN Cloudflare
# account and D1 database. See docs/hlth-phone-site.md.
#
#   ./deploy-hlth.sh dev        # local only: wrangler dev --local, a local D1, made-up secrets
#   ./deploy-hlth.sh            # deploy to the account in HLTH_ACCOUNT_ID
#
# Deploy needs, in the environment (never in this repo):
#   HLTH_ACCOUNT_ID        her Cloudflare account id (dashboard > Workers & Pages > Account ID)
#   CLOUDFLARE_API_TOKEN   a token made in HER account (Workers Scripts:Edit, D1:Edit), or
#                          `npx wrangler login` done as her
#   HLTH_TZ                her time zone, e.g. Europe/Madrid
# Optional: HLTH_SITE_TITLE (the browser tab and Home Screen name, default Vitals),
#   HLTH_WORKER_NAME (vitals-hlth), HLTH_D1_NAME (vitals-hlth), HLTH_HR_HOLD_MIN (10),
#   HLTH_DASH_PASSWORD and HLTH_INGEST_TOKEN (else made up once and kept in hlth/, gitignored).
#
# It refuses to touch your own site: the account, token, Worker name and D1 database must all
# differ from the ones in ../.env (compared without printing them) and from "vitals"/"whoop-backup".
set -euo pipefail
cd "$(dirname "$0")"
MODE="${1:-deploy}"
NAME="${HLTH_WORKER_NAME:-vitals-hlth}"
DBNAME="${HLTH_D1_NAME:-vitals-hlth}"
HOLD="${HLTH_HR_HOLD_MIN:-10}"
TITLE="${HLTH_SITE_TITLE:-Vitals}"
TZNAME="${HLTH_TZ:-}"
WR="npx -y wrangler@4"
die() { echo "deploy-hlth: $*" >&2; exit 1; }

(( ${#TITLE} <= 60 )) && [[ "$TITLE" != *[\"\\#\&\|]* ]] || die "HLTH_SITE_TITLE: up to 60 characters, without \" \\ # & |"
[[ "$HOLD" =~ ^[0-9]+$ ]] && (( HOLD >= 1 && HOLD <= 30 )) || die "HLTH_HR_HOLD_MIN must be 1-30 (minutes)"
[[ "$NAME" =~ ^[a-z0-9-]+$ ]] || die "HLTH_WORKER_NAME: lowercase letters, digits and - only"
[[ "$DBNAME" =~ ^[a-z0-9-]+$ ]] || die "HLTH_D1_NAME: lowercase letters, digits and - only"

# ---- never your own site
# your settings can be here, in the main checkout (from a git worktree) or under WHOOP_HOME
MAIN="$(cd "$(git rev-parse --git-common-dir 2>/dev/null || echo .)/.." 2>/dev/null && pwd)/whoop-tools"
OWN_FILES=("${WHOOP_HOME:-..}/.env" "../.env" "$MAIN/.env")
OWN_WRANGLER=("wrangler.jsonc" "$MAIN/worker/wrangler.jsonc")
OWN_ENV="your .env"
own() {   # every value of KEY in your .env files, one per line (never printed by this script)
  for f in "${OWN_FILES[@]}"; do [ -f "$f" ] && grep "^$1=" "$f" | cut -d= -f2- ; done; true
}
same() {  # same VALUE CANDIDATES...: is VALUE one of the candidates (compared as hashes)
  local v="$1"; shift
  [ -n "$v" ] || return 1
  local h; h="$(printf %s "$v" | shasum -a 256)"
  while IFS= read -r c; do [ -n "$c" ] && [ "$(printf %s "$c" | shasum -a 256)" = "$h" ] && return 0; done <<<"$*"
  return 1
}
own_db_ids() { for f in "${OWN_WRANGLER[@]}"; do [ -f "$f" ] && grep -o '"database_id": *"[^"]*"' "$f" | sed 's/.*"\([^"]*\)"$/\1/'; done; own CF_D1_DATABASE_ID; }
own_names() { for f in "${OWN_WRANGLER[@]}"; do [ -f "$f" ] && grep -o '"name": *"[^"]*"' "$f" | head -1 | sed 's/.*"\([^"]*\)"$/\1/'; done; }
same "$NAME" "$(own_names)" && die "the Worker name $NAME is your own site's: pick another (HLTH_WORKER_NAME)"
case "$NAME" in vitals|"${WORKER_NAME:-vitals}") die "the Worker name $NAME is your own site's: pick another (HLTH_WORKER_NAME)";; esac
case "$DBNAME" in whoop-backup|"${D1_NAME:-whoop-backup}") die "the D1 name $DBNAME is your own database's: pick another (HLTH_D1_NAME)";; esac

# ---- the front end: the same static files as your site
rm -rf dist-hlth && mkdir -p dist-hlth/static/brand
cp ../static/*.* dist-hlth/static/
cp ../static/brand/*.svg dist-hlth/static/brand/
cp ../static/index.html dist-hlth/index.html

fill() {   # fill(account, dbid, tz)
  sed -e "s/__NAME__/$NAME/" -e "s/__ACCOUNT__/$1/" -e "s/__DBNAME__/$DBNAME/" -e "s/__DBID__/$2/" \
      -e "s#__TZ__#$3#" -e "s/__HOLD__/$HOLD/" -e "s#__TITLE__#$TITLE#" hlth/wrangler.template.jsonc > hlth/wrangler.jsonc
}

if [ "$MODE" = "dev" ]; then
  # Local only: a local D1 under hlth/.wrangler, made-up secrets in hlth/.dev.vars (gitignored).
  fill "00000000000000000000000000000000" "00000000-0000-0000-0000-000000000000" "${TZNAME:-Europe/Madrid}"
  sed -i.bak '/"account_id"/d' hlth/wrangler.jsonc && rm -f hlth/wrangler.jsonc.bak
  if [ ! -s hlth/.dev.vars ]; then
    (umask 077; {
      echo "SESSION_SECRET=$(openssl rand -hex 32)"
      echo "DASH_PASSWORD=local-$(openssl rand -hex 6)"
      echo "INGEST_TOKEN=local-$(openssl rand -hex 24)"
    } > hlth/.dev.vars)
  fi
  echo "local secrets are in worker/hlth/.dev.vars (made up, local only)"
  exec $WR dev --local --config hlth/wrangler.jsonc --persist-to hlth/.wrangler/state --port "${PORT:-8788}" "${@:2}"
fi

[ "$MODE" = "deploy" ] || die "usage: $0 [dev|deploy]"
ACCOUNT="${HLTH_ACCOUNT_ID:-}"
[[ "$ACCOUNT" =~ ^[0-9a-f]{32}$ ]] || die "set HLTH_ACCOUNT_ID to her Cloudflare account id (32 hex characters)"
[ -n "$TZNAME" ] || die "set HLTH_TZ to her time zone, e.g. Europe/Madrid"
same "$ACCOUNT" "$(own CF_ACCOUNT_ID)" && die "HLTH_ACCOUNT_ID is the account in $OWN_ENV: her site needs her own account"
same "$ACCOUNT" "$(for f in "${OWN_WRANGLER[@]}"; do [ -f "$f" ] && grep -o '"account_id": *"[^"]*"' "$f" | sed 's/.*"\([^"]*\)"$/\1/'; done)" && die "HLTH_ACCOUNT_ID is your own site's account: refusing"
same "${CLOUDFLARE_API_TOKEN:-}" "$(own CF_API_TOKEN)" && die "CLOUDFLARE_API_TOKEN is the token in $OWN_ENV: make one in her account"
[ -z "${CLOUDFLARE_API_TOKEN:-}" ] && echo "no CLOUDFLARE_API_TOKEN: using the account wrangler is logged in to; it must be hers"
export CLOUDFLARE_ACCOUNT_ID="$ACCOUNT"

# ---- her D1 database: found by name in her account, made if missing
DBID="$($WR d1 list --json 2>/dev/null | node -e '
  let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const l=JSON.parse(s);const d=l.find(x=>x.name===process.argv[1]);process.stdout.write(d?d.uuid:"")}catch{}})' "$DBNAME")"
if [ -z "$DBID" ]; then
  echo "creating D1 database $DBNAME in account ${ACCOUNT:0:6}…"
  $WR d1 create "$DBNAME" >/dev/null
  DBID="$($WR d1 list --json | node -e '
    let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const d=JSON.parse(s).find(x=>x.name===process.argv[1]);process.stdout.write(d?d.uuid:"")})' "$DBNAME")"
fi
[ -n "$DBID" ] || die "couldn't find or create the D1 database $DBNAME"
same "$DBID" "$(own_db_ids)" && die "that D1 database is your own site's: refusing"
fill "$ACCOUNT" "$DBID" "$TZNAME"

$WR deploy --config hlth/wrangler.jsonc

# ---- secrets, set once (never printed)
SECRETS="$($WR secret list --config hlth/wrangler.jsonc 2>/dev/null || echo '[]')"
put() { $WR secret put "$1" --config hlth/wrangler.jsonc >/dev/null; }
if ! grep -q SESSION_SECRET <<<"$SECRETS"; then openssl rand -hex 32 | put SESSION_SECRET; echo "set SESSION_SECRET"; fi
secret_from() {   # secret_from NAME ENVVAR FILE
  local name="$1" val="${!2:-}" file="$3"
  if [ -n "$val" ]; then printf %s "$val" | put "$name"; echo "set $name (from $2)"; return; fi
  grep -q "$name" <<<"$SECRETS" && return
  [ -s "$file" ] || (umask 077; openssl rand -base64 33 | tr -d '/+=\n' | cut -c1-"$4" > "$file")
  put "$name" < "$file"
  echo "set $name (saved in worker/$file; open it to read it)"
}
secret_from DASH_PASSWORD HLTH_DASH_PASSWORD hlth/.dash_password 20
secret_from INGEST_TOKEN HLTH_INGEST_TOKEN hlth/.ingest_token 40
echo "done. Open the workers.dev URL printed above, then set up the Shortcut (docs/hlth-phone-site.md)."
