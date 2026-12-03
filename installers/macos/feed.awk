# Reads an electron-updater feed file (stable-mac.yml, stable.yml, ...) and prints one line per
# entry under "files:": "<url> <sha512>". Values may be inline ("url: x") or YAML folded/literal
# blocks with the value on the next line ("url: >-" then the value), which DeepSeek's feed uses.
# Plain POSIX awk, so it runs on a stock Mac with nothing installed.
function value(line) { sub(/^[ \t]*-?[ \t]*[A-Za-z0-9]+:[ \t]*/, "", line); sub(/[ \t]+$/, "", line); return line }
function set(k, v) { if (k == "url") url = v; else sha = v }
function emit() { print url, sha; url = ""; sha = "" }
pending != "" { v = $0; gsub(/^[ \t]+|[ \t]+$/, "", v); if (v == "") next; set(pending, v); pending = ""; next }
/^files:/ { infiles = 1; next }
/^[^ \t-]/ { if (url != "") emit(); infiles = 0; next }
infiles && /^[ \t]*-[ \t]*url:/ { if (url != "") emit() }
infiles && /^[ \t]*-?[ \t]*(url|sha512):/ {
  key = $0; sub(/^[ \t]*-?[ \t]*/, "", key); sub(/:.*/, "", key); v = value($0)
  if (v ~ /^[>|][-+]?$/ || v == "") pending = key; else set(key, v)
}
END { if (url != "") emit() }
