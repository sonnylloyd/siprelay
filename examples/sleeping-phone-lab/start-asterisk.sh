#!/bin/sh
set -eu
mkdir -p /tmp/sleep-asterisk/etc /tmp/sleep-asterisk/run /tmp/sleep-asterisk/db /tmp/sleep-asterisk/log /tmp/sleep-asterisk/spool
cp /lab-config/*.conf /tmp/sleep-asterisk/etc/
module_directory=''
for candidate in /usr/lib/asterisk/modules /usr/lib/*/asterisk/modules; do
  if [ -d "$candidate" ]; then module_directory="$candidate"; break; fi
done
test -n "$module_directory"
cat > /tmp/sleep-asterisk/etc/asterisk.conf <<EOF
[directories]
astetcdir=/tmp/sleep-asterisk/etc
astmoddir=$module_directory
astvarlibdir=/var/lib/asterisk
astdbdir=/tmp/sleep-asterisk/db
astkeydir=/var/lib/asterisk/keys
astdatadir=/usr/share/asterisk
astagidir=/var/lib/asterisk/agi-bin
astspooldir=/tmp/sleep-asterisk/spool
astrundir=/tmp/sleep-asterisk/run
astlogdir=/tmp/sleep-asterisk/log
[options]
runuser=root
rungroup=root
EOF
exec asterisk -f -C /tmp/sleep-asterisk/etc/asterisk.conf
