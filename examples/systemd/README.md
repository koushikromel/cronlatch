# systemd

`/etc/systemd/system/backup.service`:

```ini
[Unit]
Description=Nightly backup

[Service]
Type=oneshot
Environment=PING_URL=https://cronlatch.you.workers.dev/ping/<key>
ExecStartPre=-/usr/bin/curl -fsS -m 10 --retry 2 ${PING_URL}/start
ExecStart=/usr/local/bin/backup.sh
ExecStartPost=-/usr/bin/curl -fsS -m 10 --retry 2 ${PING_URL}
ExecStopPost=/bin/sh -c '[ "$SERVICE_RESULT" = success ] || /usr/bin/curl -fsS -m 10 --retry 2 ${PING_URL}/fail'
```

`/etc/systemd/system/backup.timer`:

```ini
[Timer]
OnCalendar=*-*-* 03:00:00
Persistent=true

[Install]
WantedBy=timers.target
```

A leading `-` on a command means a failed ping doesn't fail the unit. `ExecStopPost` runs for failures too and reports `/fail`. If the timer stops firing entirely, the missing ping raises the alert.
