# crontab

Add the ping to the end of the line, joined with `&&` so it only runs on success:

```cron
# every night at 03:00
0 3 * * *  /usr/local/bin/backup.sh && curl -fsS -m 10 --retry 3 https://cronlatch.you.workers.dev/ping/<key> > /dev/null
```

To also catch failures, hangs and see output, wrap the command (the exit code and the end of the output are reported, and `cronlatch run` exits with your command's code):

```cron
0 3 * * *  npx --yes cronlatch run --url https://cronlatch.you.workers.dev/ping/<key> -- /usr/local/bin/backup.sh
```

Or without Node.js, using a shell wrapper:

```sh
#!/bin/sh
# /usr/local/bin/with-heartbeat <ping-url> <command…>
url="$1"; shift
curl -fsS -m 10 --retry 2 "$url/start" > /dev/null || true
out=$("$@" 2>&1); code=$?
printf '%s' "$out" | tail -c 2000 | curl -fsS -m 10 --retry 2 --data-binary @- "$url/$code" > /dev/null || true
exit $code
```

Create the heartbeat with a cron schedule matching the line (`0 3 * * *`), a grace period longer than the job takes, and the server's time zone.
