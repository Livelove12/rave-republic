# Public team testing

The `testing` branch is for the public `raverepublicstart` test deployment, separate from `main`.

Real payments remain disabled by the server-side readiness and escrow-adapter gates. Neither branch schedules economy jobs: the five-minute cron was removed in `35977c9`, so nothing invokes `/api/economy/jobs` on a timer. Re-adding a schedule requires the reviewed integration and hosting configuration first.

Do not configure real custody keys or funded production accounts on this site. Use an isolated test database and test authentication configuration. Without persistent Postgres, hosted in-memory data can reset or differ between server instances; durable multiplayer and account testing must not be claimed until shared storage is configured and verified.
