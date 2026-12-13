# The stand-in for the office NAS: one container that serves one share over SMB
# and over WebDAV.
FROM alpine:3.22
RUN apk add --no-cache samba rclone
COPY smb.conf /etc/samba/smb.conf
COPY start.sh /start.sh
EXPOSE 445 8080 8081
CMD ["sh", "/start.sh"]
