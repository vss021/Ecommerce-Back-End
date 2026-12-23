# ShopSphere API

REST API for a multi-vendor e-commerce marketplace: shoppers, sellers and admins.
Node.js 22 · Express 5 · MongoDB (Mongoose 8) · Zod · Vitest.

- Interactive docs: `http://localhost:4000/docs` (OpenAPI JSON at `/api/v1/openapi.json`, generated from the route definitions)
- Health: `/healthz` (liveness), `/readyz` (database)

## Quick start

```bash
cp .env.example .env            # then edit secrets
npm install
npm run seed -- --reset         # demo data (refuses NODE_ENV=production)
npm run dev                     # http://localhost:4000
```

MongoDB must run as a **replica set** for multi-document transactions (checkout, cancellations).
Atlas always is. Locally: `mongod --replSet rs0` once, then `mongosh --eval "rs.initiate()"`, and use
`MONGO_URI=mongodb://127.0.0.1:27017/shopsphere?replicaSet=rs0`. Without a replica set the API still works
and falls back to compensating writes (a warning is logged at boot).

Or run the full stack (API, web, MongoDB, Mailpit) from the parent folder: `docker compose up --build`.

Seed accounts (password `Passw0rd!`): `admin@shopsphere.dev`, `seller@shopsphere.dev`, `seller2@shopsphere.dev`, `buyer@shopsphere.dev`. Coupons: `WELCOME10`, `FLAT100`.

## Scripts

| Script | What it does |
|---|---|
| `npm run dev` / `npm start` | Start with nodemon / plain node |
| `npm test` | Integration tests (Vitest + Supertest on an in-memory MongoDB replica set) |
| `npm run lint` / `npm run format` | ESLint / Prettier |
| `npm run seed -- --reset` | Demo catalog, users, banners, coupons, a delivered order and reviews |
| `npm run create-admin -- you@example.com "Str0ngPass" "Your Name"` | Create or promote an admin |
| `npm run migrate:legacy -- --dry-run` | Migrate v1 data (moderators → sellers, old products → drafts) |

## Architecture

```
src/
  config/      env (Zod-validated at boot), db, logger (pino)
  lib/         router builder (auth + validation + OpenAPI in one place), errors, utils, cache
  middlewares/ auth (JWT + role), security (rate limits, CSRF, $-key stripping), errors
  models/      user, catalog, commerce, platform
  services/    commerce (pricing, stock, orders, refunds, ledger), payments (Razorpay, mock),
               session (tokens), email (templates), invoice (GST PDF), platform (audit, notify, uploads)
  modules/     auth, catalog, shop, payments, seller, admin, ai   ← HTTP routes
  jobs/        payment expiry, abandoned carts, ledger maturity, order completion (Mongo lease locks)
```

Every route is declared through `module(prefix, tag).get/post/...(path, { auth, roles, body, query, params, summary }, handler)`.
The same declaration enforces authentication, validates input with Zod (`req.valid`), and documents the route in OpenAPI.

Responses: `{ success: true, data, meta? }` · errors: `{ success: false, error: { code, message, details? }, requestId }`.
**All money is integer paise.**

## Key behaviours

- **Auth**: 15-minute access token + 30-day rotating refresh token (httpOnly cookies; refresh path-scoped). Reusing a rotated refresh token revokes the whole session family. Email OTP (10 min, 5 attempts), account lockout after 5 failed logins, password reset tokens are hashed and single-use, `tokenVersion` kills every session on password change or ban. Google sign-in when `GOOGLE_CLIENT_ID/SECRET` are set.
- **CSRF**: browser sessions must send `X-CSRF-Token` (from `GET /api/v1/auth/csrf`) on writes. Bearer-token clients are exempt.
- **Checkout**: the cart is always re-priced from the database. Stock is decremented with conditional updates inside a transaction, so concurrent buyers can't oversell (there is a test for this). Online orders reserve stock for `PAYMENT_WINDOW_MIN` minutes, after which a job cancels them and releases the stock.
- **Payments**: `PAYMENT_PROVIDER=razorpay` (UPI, cards, netbanking) or `mock` (dev/tests only; refused in production). Signature verification on return, and a webhook as the source of truth: point Razorpay at `POST {API}/api/v1/payments/webhooks/razorpay` with events `payment.captured`, `payment.failed`, `refund.processed`. Webhooks are verified and deduplicated.
- **Orders**: per-item fulfilment (`confirmed → packed → shipped → out_for_delivery → delivered`) by each seller, cancellations with automatic restock + refund (gateway for online money, wallet for COD/wallet money), returns within the category's window, GST invoice PDF (CGST/SGST vs IGST by seller and buyer state).
- **Marketplace money**: delivered items credit the seller ledger (sale − commission). Credits become available after the return window, and admins record payouts against available balances.
- **AI (optional, `ANTHROPIC_API_KEY`)**: listing writer for sellers, review summaries on product pages, and a shopping-assistant chat that uses tools to read live products and the user's orders. Uses `claude-opus-5-5` with server-side refusal fallbacks.

## Production checklist

- `NODE_ENV=production`, strong `JWT_ACCESS_SECRET` (≥32 chars) and `ENCRYPTION_KEY` (64 hex)
- HTTPS everywhere. Behind a proxy set `TRUST_PROXY=1`. Serve web + API from the same site (e.g. `shop.com` + `api.shop.com`, or one origin with `/api` proxied as in `front-end/nginx.conf`); otherwise set `COOKIE_SAMESITE=none`
- MongoDB Atlas (replica set, backups, point-in-time restore)
- Real SMTP provider with SPF/DKIM/DMARC on your domain
- Razorpay live keys + webhook secret; Cloudinary for images
- `SENTRY_DSN` (and `npm i @sentry/node`) for error tracking; ship pino JSON logs to your log platform
- Run more than one API instance behind a load balancer. The rate-limit store and in-memory cache are per-instance; move them to Redis when you scale out

## Migrating from v1

v1 stored users in `users` (kept), and products/orders/carts in `productmodels`/`ordermodels`/`cartmodels` (left untouched).
`npm run migrate:legacy -- --dry-run` previews the changes; without the flag it:
converts `moderator` users to `seller` with an approved store profile, normalises user fields, and copies old products into the new catalog as **drafts** (prices converted to paise, inventory becomes a single variant).
