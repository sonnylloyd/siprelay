#!/bin/sh
set -eu
: "${RTPENGINE_PUBLIC_ADDRESS:?Set the publicly reachable media IP}"
media_ip=$(getent ahostsv4 "${RTPENGINE_MEDIA_BIND:-rtpengine-media}" | awk 'NR==1 {print $1}')
control_ip=$(getent ahostsv4 "${RTPENGINE_CONTROL_BIND:-rtpengine-control}" | awk 'NR==1 {print $1}')
test -n "$media_ip" && test -n "$control_ip"
exec /usr/local/bin/rtpengine --foreground --table=-1 --log-stderr --log-level=5 \
  --pidfile=/tmp/rtpengine.pid --listen-ng="$control_ip:2223" \
  --interface="external/$media_ip!$RTPENGINE_PUBLIC_ADDRESS" --interface="internal/$media_ip" \
  --port-min="${RTPENGINE_PORT_MIN:-20000}" --port-max="${RTPENGINE_PORT_MAX:-20999}" \
  --timeout=60 --silent-timeout=3600 --offer-timeout=180 --delete-delay=0 \
  --final-timeout="${RTPENGINE_SESSION_TTL_SECONDS:-86400}"
