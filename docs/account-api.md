# Account API

The Bun site exposes these routes under `/api/account`:

- `POST /register` — create an email/password account.
- `POST /login` — authenticate and issue a 30-day HttpOnly, Secure, SameSite=Lax session cookie.
- `GET /me` — return the authenticated account.
- `POST /logout` — revoke the current session.

## Required deployment configuration

Set `DATABASE_URL` on the official website service to a private PostgreSQL connection string. Apply `db/financial_rails.sql` before enabling account traffic. The API deliberately returns HTTP 503 while the database URL is absent.

Passwords are hashed with Bun's password API (Argon2id default). Session tokens are random, stored only as SHA-256 hashes, and are revoked on logout. Responses are marked no-store. Registration and login have a basic per-process rate limit; production deployment still needs edge-level rate limiting, monitoring, backup/restore tests, and email verification / account recovery before public onboarding.

## Explicit scope boundary

This API creates user identities and login sessions only. It does not create blockchain wallets, derive deposit addresses, credit balances, process withdrawals, execute swaps, or custody private keys. Those operations remain disabled until chain-specific address derivation, observer finality/reorg handling, ledger reconciliation, and audited signing are integrated.


## Bitcoin Mainnet broadcast authorization

The wallet's external Bitcoin Mainnet broadcast route requires an authenticated account session from `/api/account/login` or `/api/account/register`. The server checks the exact same-origin `Origin` header and, when present, rejects cross-site Fetch Metadata before forwarding the signed raw transaction to the isolated observer using the server-side `MAINNET_OBSERVER_TOKEN`. Browser code never receives the observer token, Bitcoin RPC token, or node RPC token. The raw transaction must already be signed by an external Bitcoin wallet; this route does not spend or convert the network's native BTC balance.
