#!/usr/bin/env bash
# Starts the Grimmory app the way Runtipi does and checks through the WAF that
# normal use works and that attacks and undocumented API calls are denied.
#
#   scripts/grimmory-waf/smoke-test.sh          test and clean up
#   KEEP=1 scripts/grimmory-waf/smoke-test.sh   leave the stack running
set -euo pipefail

repo="$(cd "$(dirname "$0")/../.." && pwd)"
work="$(mktemp -d)"
port="${PORT:-18760}"
base="http://127.0.0.1:${port}"
password="Sm0ke-test'; DROP TABLE users;--"

# Same layout and variables as a Runtipi installation
mkdir -p "$work/apps/test" "$work/app-data/test/grimmory/bookdrop"
cp -R "$repo/apps/grimmory" "$work/apps/test/grimmory"
cat > "$work/app.env" <<EOF
ROOT_FOLDER_HOST=$work
APP_STORE_ID=test
APP_DATA_DIR=$work/app-data/test/grimmory
APP_PROTOCOL=http
APP_DOMAIN=127.0.0.1:$port
TZ=Etc/UTC
GRIMMORY_DB_PASSWORD=$(openssl rand -hex 16)
GRIMMORY_DB_ROOT_PASSWORD=$(openssl rand -hex 16)
EOF
cat > "$work/override.yml" <<EOF
services:
  caddy:
    ports:
      - "127.0.0.1:$port:6060"
EOF

compose() {
  docker compose --project-name grimmory-smoke --env-file "$work/app.env" \
    -f "$work/apps/test/grimmory/docker-compose.yml" -f "$work/override.yml" "$@"
}

cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then compose logs --tail 60 || true; fi
  if [ -n "${KEEP:-}" ]; then
    echo "Stack left running at $base (project grimmory-smoke, files in $work)"
    return
  fi
  compose down --volumes --timeout 5 >/dev/null 2>&1 || true
  # The containers created files as other users
  docker run --rm --entrypoint rm -v "$work:/work" "$(compose config --images | grep mariadb)" -rf /work/app-data >/dev/null 2>&1 || true
  rm -rf "$work" || true
}
trap cleanup EXIT

compose up --detach --wait --wait-timeout 300

failures=0
# expect <status regex> <description> <curl args...>
expect() {
  local want="$1" what="$2" got
  shift 2
  got="$(curl -s -o "$work/body" -w '%{http_code}' --max-time 60 --path-as-is "$@" || true)"
  if [[ "$got" =~ ^($want)$ ]]; then
    echo "ok    $got  $what"
  else
    echo "FAIL  $got  $what (expected $want)"
    head -c 300 "$work/body"; echo
    failures=$((failures + 1))
  fi
}
json=(-H 'Content-Type: application/json')

echo "--- normal use"
expect 200 "web client" "$base/"
expect 200 "client-side route" "$base/login"
expect 200 "healthcheck" "$base/api/v1/healthcheck"
expect 200 "public settings" "$base/api/v1/public-settings"
credentials="$(PASSWORD="$password" python3 -c 'import json,os; print(json.dumps({"username":"admin","password":os.environ["PASSWORD"]}))')"
setup="$(PASSWORD="$password" python3 -c 'import json,os; print(json.dumps({"username":"admin","email":"admin@example.com","name":"Admin","password":os.environ["PASSWORD"]}))')"
expect 200 "create the admin account" "${json[@]}" -d "$setup" "$base/api/v1/setup"
expect 200 "log in" "${json[@]}" -d "$credentials" "$base/api/v1/auth/login"
token="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["accessToken"])' "$work/body")"
auth=(-H "Authorization: Bearer $token")
expect 200 "current user" "${auth[@]}" "$base/api/v1/users/me"
expect 200 "version with cache buster" "${auth[@]}" "$base/api/v1/version?_=1766700000000"
expect 200 "create a library" "${auth[@]}" "${json[@]}" \
  -d '{"name":"Books","icon":"book","iconType":"LUCIDE","paths":[{"path":"/books"}],"watch":false}' "$base/api/v1/libraries"
expect "200|404" "cover URL with token and bare timestamp" "$base/api/v1/media/book/1/cover?2026-12-26T07:39:23.123Z&token=$token"
head -c 20000000 /dev/urandom > "$work/large.epub"
expect "2.." "upload a 20 MB book" "${auth[@]}" -H 'Expect:' -F "file=@$work/large.epub" "$base/api/v1/files/upload/bookdrop"
expect 401 "OPDS asks for credentials" "$base/api/v1/opds/catalog?q=dune&page=1&size=20"
expect 101 "WebSocket upgrade" --http1.1 --max-time 3 -H 'Connection: Upgrade' -H 'Upgrade: websocket' \
  -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' "$base/ws"

echo "--- content that resembles an attack"
# 404: the request passed the WAF, but the book does not exist
send() { # <method> <path> <JSON> <description> [status regex]
  expect "${5:-2..|404}" "$4" -X "$1" "${auth[@]}" "${json[@]}" --data-raw "$3" "$base$2"
}
send PUT /api/v1/books/1/metadata '{"metadata":{"title":"SQL; DROP TABLE x","authors":["Ann O'"'"'Neil"],"audiobookCover":null,"description":"<p>It'"'"'s <b>easy</b>: SELECT * FROM t WHERE a=1 OR 1=1</p><p><a href=\"https://example.com/a?b=c\">More</a></p>"},"clearFlags":{}}' "HTML description with SQL"
send POST /api/v1/books/progress '{"bookId":1,"epubProgress":{"cfi":"epubcfi(/6/4!/4/2)","href":"OEBPS/text/c1.xhtml","percentage":0.30000000000000004}}' "reading progress"
send POST /api/v1/icons '{"svgName":"smoke","svgData":"<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 24 24\"><path d=\"M12 2L2 7l10 5 10-5z\" fill=\"currentColor\"/></svg>"}' "SVG icon"
send POST /api/v1/icons/batch '{"icons":[{"svgName":"smoke2","svgData":"<svg xmlns=\"http://www.w3.org/2000/svg\"><path d=\"M1 1h2\"/></svg>"}]}' "SVG icon batch"
send PUT /api/v1/settings '[{"name":"KOBO_SETTINGS","value":{"convertToKepub":false,"conversionLimitInMb":100,"convertCbxToEpub":false,"conversionLimitInMbForCbx":100,"conversionImageCompressionPercentage":85,"forceEnableHyphenation":false,"forwardToKoboStore":true}}]' "Kobo settings"
send PUT /api/v1/settings '[{"name":"UPLOAD_FILE_PATTERN","value":"{authors:first}/<{series}/><{seriesIndex}. >{title}< - {authors}>"}]' "file name pattern"
send PUT /api/v1/settings '[{"name":"OPDS_SERVER_ENABLED","value":"true"}]' "enable OPDS"
send POST /api/v2/opds-users '{"username":"opds","password":"x'"'"'; select 1--","sortOrder":"RECENT"}' "OPDS user"
expect 200 "OPDS catalogue" -u "opds:x'; select 1--" "$base/api/v1/opds"
expect 200 "OPDS search" -u "opds:x'; select 1--" "$base/api/v1/opds/catalog?q=sql&page=1&size=5"

echo "--- denied"
expect 403 "unknown endpoint" "${auth[@]}" "$base/api/v1/does-not-exist"
expect 403 "unknown endpoint, encoded prefix" "${auth[@]}" "$base/%61pi/v1/does-not-exist"
expect 403 "unknown endpoint, double slash" "${auth[@]}" "$base//api/v1/does-not-exist"
expect 403 "unknown endpoint, dot segments" "${auth[@]}" "$base/x/../api/v1/does-not-exist"
expect 403 "API documentation" "$base/api/openapi.json"
expect 403 "undeclared method" "${auth[@]}" -X DELETE "$base/api/v1/healthcheck"
expect 403 "undeclared query parameter" "${auth[@]}" "$base/api/v1/users/me?debug=true"
expect 403 "undeclared JSON property" "${json[@]}" -d '{"username":"a","password":"b","admin":true}' "$base/api/v1/auth/login"
expect 403 "wrong content type" -H 'Content-Type: text/plain' -d '{}' "$base/api/v1/auth/login"
expect "400|403" "malformed JSON" "${json[@]}" -d '{"username":' "$base/api/v1/auth/login"
expect 403 "malformed token" "$base/api/v1/media/book/1/cover?token=nope"
expect 403 "write outside the API" -X POST -d 'a=b' "$base/login"
expect 403 "SQL injection" "$base/?q=1%27%20OR%20%271%27=%271%27--%20-"
expect 403 "cross-site scripting" "$base/?q=%3Cscript%3Ealert(1)%3C/script%3E"
expect "400|403" "path traversal" "${auth[@]}" "$base/api/v1/epub/1/file/..%2f..%2f..%2fetc%2fpasswd"
expect "403|413" "oversized body without credentials" "${json[@]}" -H 'Expect:' --data-binary "@$work/large.epub" "$base/api/v1/auth/login"

send POST /api/v1/icons '{"svgName":"bad","svgData":"<svg xmlns=\"http://www.w3.org/2000/svg\"><script>alert(1)</script></svg>"}' "SVG with a script" 403
send POST /api/v1/icons '{"svgName":"bad","svgData":"<svg xmlns=\"http://www.w3.org/2000/svg\" onload=\"alert(1)\"></svg>"}' "SVG with an event handler" 403
send POST /api/v1/icons/batch '{"icons":[{"svgName":"bad","svgData":"<svg><a href=\"jav&#x61;script:alert(1)\">x</a></svg>"}]}' "SVG with an encoded script URL" 403
send PUT /api/v1/books/1/metadata '{"metadata":{"description":"<img src=x onerror=alert(1)>"}}' "description with an event handler" 403
send PUT /api/v1/books/1/metadata '{"metadata":{"title":"<script>alert(1)</script>"}}' "title with a script" 403

echo "--- secrets"
if compose logs caddy 2>&1 | grep -qF -e "$token" -e "Sm0ke-test"; then
  echo "FAIL  a token or password was written to the WAF log"
  failures=$((failures + 1))
else
  echo "ok    no token or password in the WAF log"
fi

[ "$failures" -eq 0 ] || { echo "$failures check(s) failed"; exit 1; }
echo "All checks passed"
