# cronlatch for Python

Client for [cronlatch](https://github.com/koushikromel/cronlatch): report heartbeats, verify signed job requests, and manage monitors. Standard library only; Python 3.9+.

```python
from cronlatch import monitor, ping, verify_signature, Client

with monitor(PING_URL):        # start, then success, or fail with the traceback
    run_backup()

ping(PING_URL, "fail", body="disk full")
verify_signature(SECRET, request.headers, request.body)
```

Command line: `python -m cronlatch run --url <ping-url> -- ./backup.sh`

Documentation: https://github.com/koushikromel/cronlatch/blob/main/docs/cli.md

License: MIT.
