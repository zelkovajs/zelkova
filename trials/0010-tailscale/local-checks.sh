#!/bin/sh
# The local checks of trial 0010. They need Docker and no tailnet. No container
# here has an auth key, and no Tailscale container has a route to the internet.
# The script removes each container, network, volume and image that it makes.
set -u
cd "$(dirname "$0")"

# compose.yaml needs both key variables. The local checks start no Tailscale
# container that uses them, so a placeholder replaces each real key.
export TS_AUTHKEY_ROUTER=not-used TS_AUTHKEY_OPERATOR=not-used

failed=0
pass() { echo "PASS local $1"; }
fail() { echo "FAIL local $1"; failed=$((failed + 1)); }
dc() { docker compose --profile local "$@"; }

cleanup() {
  dc down --volumes --remove-orphans --rmi local >/dev/null 2>&1
}
trap cleanup EXIT

# 1. The compose file is valid with each profile.
if docker compose --profile local --profile tailnet \
  --profile userspace config --quiet; then
  pass "1: compose.yaml is valid with each profile"
else
  fail "1: compose.yaml is valid with each profile"
fi

# 2. The office network is internal, and no service publishes a port.
if docker compose --profile local --profile tailnet --profile userspace config --format json 2>/dev/null |
  node -e '
    const c = JSON.parse(require("fs").readFileSync(0, "utf8"));
    const ports = Object.entries(c.services).filter(([, s]) => s.ports?.length).map(([n]) => n);
    if (c.networks.office.internal !== true || ports.length) { console.error({ ports }); process.exit(1); }'; then
  pass "2: the office network is internal, and no service publishes a port"
else
  fail "2: the office network is internal, and no service publishes a port"
fi

dc build --quiet || { echo "FAIL local: the build failed"; exit 1; }
dc up --detach --wait files office-db >/dev/null 2>&1 || dc up --detach files office-db >/dev/null
# postgres needs a few seconds for its first start.
for _ in $(seq 1 30); do
  dc exec -T office-db pg_isready -p 15432 -U trial >/dev/null 2>&1 && break
  sleep 1
done

# 3. A probe in the office network reaches SMB, WebDAV and PostgreSQL directly.
echo "--- 3: checks.mjs in the office network (TRIAL_MODE=direct)"
if dc run --rm --no-deps probe; then pass "3: the stand-in NAS serves SMB, WebDAV and PostgreSQL"; else fail "3"; fi

# 4. The operator container with no Tailscale reaches nothing in the office.
echo "--- 4: checks.mjs in the operator network with no Tailscale (TRIAL_MODE=no-tailscale)"
if dc run --rm --no-deps operator-alone; then pass "4: the operator container cannot reach the office without Tailscale"; else fail "4"; fi

# 5. The proxy clients work through the SOCKS5 and HTTP proxies of tailscaled.
echo "--- 5: checks.mjs beside tailscaled in userspace mode, with no login (TRIAL_MODE=local-userspace)"
dc up --detach local-ts >/dev/null
sleep 2
if dc run --rm --no-deps local-us; then pass "5: fetch and pg reach the office through the proxies of tailscaled"; else fail "5"; fi
echo "--- 5: the state of tailscaled (it has no login)"
dc exec -T local-ts tailscale status 2>&1 | head -3

# 6. A kernel SMB mount fails with no added capability, and works with CAP_SYS_ADMIN.
echo "--- 6: a kernel SMB mount"
mount_cmd='mkdir -p /mnt/office && mount -t cifs //10.210.0.10/office /mnt/office -o "username=trial,password=$TRIAL_FILES_PASSWORD,vers=3.0" && cat /mnt/office/hello.txt && umount /mnt/office'
if dc run --rm --no-deps probe sh -c "$mount_cmd" >/dev/null 2>&1; then
  fail "6a: a mount with no added capability unexpectedly worked"
else
  pass "6a: a mount with no added capability fails"
fi
if out=$(dc run --rm --no-deps mount-probe sh -c "$mount_cmd" 2>&1) && echo "$out" | grep -q 'hello from the office NAS'; then
  pass "6b: a mount with CAP_SYS_ADMIN reads hello.txt"
else
  echo "$out" | tail -3
  fail "6b: a mount with CAP_SYS_ADMIN reads hello.txt"
fi

if [ "$failed" -eq 0 ]; then echo "RESULT: all local checks passed"; else echo "RESULT: $failed local checks failed"; fi
exit "$failed"
