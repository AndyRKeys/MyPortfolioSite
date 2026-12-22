#!/usr/bin/env python3
"""acme-dns-auth.py: certbot --manual-auth-hook for DNS-01 through acme-dns (#626).

certbot runs this inside the certbot container (see scripts/infra/dev-cert.sh)
once per challenge, with CERTBOT_DOMAIN and CERTBOT_VALIDATION set. It sets
the TXT record that `_acme-challenge.<domain>` points at (a one-time CNAME in
Namecheap) by calling the acme-dns /update API.

Credentials come from the JSON file that `dev-cert.sh setup` saved after
registering, at ACME_DNS_CREDS (default /etc/letsencrypt/acme-dns.json):
  {"server": "...", "username": "...", "password": "...",
   "subdomain": "...", "fulldomain": "..."}

Standard library only, because the certbot image has no curl.
Logs one "[acme-dns] ..." line saying what happened: success on stdout,
failures on stderr. It never prints the password. Exits non-zero on any
failure, so certbot stops instead of waiting on a record that was never set.
"""
import json
import os
import sys
import urllib.error
import urllib.request

TIMEOUT_S = 30


def log(msg, ok=False):
    # certbot shows a hook's stderr as "error output", so success goes to stdout
    # (kept in certbot's log) and only failures to stderr.
    print(f"[acme-dns] {msg}", file=sys.stdout if ok else sys.stderr, flush=True)


def main():
    domain = os.environ.get("CERTBOT_DOMAIN", "")
    validation = os.environ.get("CERTBOT_VALIDATION", "")
    creds_path = os.environ.get("ACME_DNS_CREDS", "/etc/letsencrypt/acme-dns.json")

    if not domain or not validation:
        log("status=failed reason=missing-env "
            "expect CERTBOT_DOMAIN and CERTBOT_VALIDATION (run by certbot only)")
        return 2

    try:
        with open(creds_path, encoding="utf-8") as f:
            creds = json.load(f)
        server = creds["server"].rstrip("/")
        username, password = creds["username"], creds["password"]
        subdomain, fulldomain = creds["subdomain"], creds["fulldomain"]
    except (OSError, ValueError, KeyError) as e:
        log(f"status=failed reason=bad-credentials file={creds_path} "
            f"error={type(e).__name__}: {e} fix='run: bash scripts/infra/dev-cert.sh setup'")
        return 2

    body = json.dumps({"subdomain": subdomain, "txt": validation}).encode()
    req = urllib.request.Request(
        f"{server}/update",
        data=body,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "X-Api-User": username,
            "X-Api-Key": password,
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT_S) as resp:
            status = resp.status
            reply = json.loads(resp.read() or b"{}")
    except urllib.error.HTTPError as e:
        detail = e.read()[:200].decode(errors="replace")
        log(f"status=failed reason=http-{e.code} domain={domain} server={server} reply={detail!r}")
        return 1
    except (urllib.error.URLError, TimeoutError, ValueError) as e:
        log(f"status=failed reason=unreachable domain={domain} server={server} "
            f"error={type(e).__name__}: {e}")
        return 1

    # acme-dns echoes the TXT value it stored. Anything else means it didn't.
    if status != 200 or reply.get("txt") != validation:
        log(f"status=failed reason=not-stored domain={domain} http={status} reply={reply!r}")
        return 1

    log(f"status=ok domain={domain} record={fulldomain}", ok=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
