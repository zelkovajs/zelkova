#!/bin/sh
# Starts the stand-in NAS. TRIAL_FILES_PASSWORD is a throwaway password of the
# closed office network. It is not a secret.
set -eu
: "${TRIAL_FILES_PASSWORD:?}"

adduser -D -H -s /sbin/nologin trial 2>/dev/null || true
printf '%s\n%s\n' "$TRIAL_FILES_PASSWORD" "$TRIAL_FILES_PASSWORD" | smbpasswd -a -s trial

mkdir -p /srv/office/contracts
echo 'hello from the office NAS' > /srv/office/hello.txt
echo 'contract 1' > /srv/office/contracts/c-001.txt
chown -R trial /srv/office

# WebDAV on 8080. Port 8081 serves the same share. The ACL of the trial does not
# allow 8081, so a refusal there shows that the ACL applies.
rclone serve webdav /srv/office --addr :8080 --addr :8081 \
  --user trial --pass "$TRIAL_FILES_PASSWORD" &

exec smbd --foreground --debug-stdout --no-process-group
