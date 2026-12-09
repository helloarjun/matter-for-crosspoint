# Deploying Matter on Cloudflare

Use the guarded entry points in `worker/` for every deployment, dry run, and version upload, including one-off repairs. Run `python3 setup.py deploy` or `python3 setup.py upload-version` with the required Cloudflare flags. Scripts can import `run_deployment` from `setup.py`. Pass secret values through a permission-restricted secrets file.

Cloudflare can print existing remote plaintext bindings during a configuration comparison, including a failed upload. Route both child streams to the guard even when credentials are already configured as Secrets. Use the exit status and separately queried metadata for diagnostics. Only print expected non-secret fields such as binding types. Never dump raw settings, CLI output, or diffs into a console, log, chat, or PR.
