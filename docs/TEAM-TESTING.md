# Public team testing

The `testing` branch is for the public `raverepublicstart` test deployment, separate from `main`.

Real payments remain disabled by the server-side readiness and escrow-adapter gates. The test deployment intentionally has no payment cron schedule; the production five-minute scheduler remains defined on `main` and still requires reviewed integration and hosting configuration before activation.

Do not configure real custody keys or funded production accounts on this site. Use an isolated test database and test authentication configuration. Without persistent Postgres, hosted in-memory data can reset or differ between server instances; durable multiplayer and account testing must not be claimed until shared storage is configured and verified.
