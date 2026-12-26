# PizzaHub Server

Express and MongoDB API for PizzaHub, a pizza ordering and delivery platform. The [Next.js client](https://github.com/sahilyasar/PizzaHub-Client) hosts Better Auth and its database adapter. The [Express server](https://github.com/sahilyasar/PizzaHub-Server) uses `jose` to verify Better Auth JWTs against the client's published keys.

## Run locally

1. Install dependencies with `npm ci` in each repository.
2. Set `MONGODB_URI` in both apps. Use the same MongoDB replica set or Atlas cluster (`PizzaHub` database); menu approval and order creation use MongoDB transactions.
3. Set `BETTER_AUTH_URL` in both apps to the client origin (e.g. `http://localhost:3000`). In the client, also set `BETTER_AUTH_SECRET`, `PIZZAHUB_SERVER_URL` (e.g. `http://localhost:8000`), and `IMGBB_API_KEY`. Set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` to enable Google sign-in. The server accepts `PORT` (default `8000`).
4. Run `npm run dev` in both repositories. Use `npm start` to run the Express server without watch mode.

## Deploy

Use Node.js 24. On a Node.js web service, install with `npm ci` and start with `npm start`. The app uses the host's `PORT` when supplied. `npm test` checks JavaScript syntax.

Set `MONGODB_URI` to the same production replica set or Atlas cluster as the client, and allow your hosts to connect to it. Set `BETTER_AUTH_URL` to the public HTTPS origin of the **Next.js site**, not the Express origin: it is used for CORS, JWT verification, and Stripe return links. Point the client's `PIZZAHUB_SERVER_URL` to the deployed Express origin.

To enable Premium, add `STRIPE_SECRET_KEY`, a matching one-time `STRIPE_PRICE_ID`, and the endpoint's `STRIPE_WEBHOOK_SECRET` to the server host. Use test-mode values if you are only demonstrating the project.

## API

All Express routes below are under `/api`. Send JSON objects for `POST` and `PATCH`; cancel an order with an empty object (`{}`). For image uploads, send multipart form data with the `image` field to the **Next.js** `POST /api/dashboard/upload` route. Submit the returned URL as the only entry in the `images` array when creating a menu item or replacing its image.

| Access | Routes |
| --- | --- |
| Public | `GET /menu` |
| Any signed-in role | `GET /menu/:id`, `GET/PATCH /profile`, `GET /overview` |
| Customer | `GET/POST /customer/orders`, `GET /customer/orders/:id`, `PATCH /customer/orders/:id/cancel`, `GET /customer/favorites`, `PATCH /customer/favorites/:id` |
| Vendor | `GET/POST /vendor/items`, `GET/PATCH/DELETE /vendor/items/:id`, `PATCH /vendor/items/:id/availability`, `GET /vendor/orders`, `PATCH /vendor/orders/:id`, `GET /vendor/subscription`, `POST /vendor/subscription/checkout`, `POST /vendor/subscription/confirm`, `POST /vendor/subscription/cancel` |
| Admin | `GET /admin/users`, `PATCH /admin/users/:id/block`, `GET /admin/items`, `PATCH/DELETE /admin/items/:id`, `GET /admin/transactions` |
| Stripe (signed) | `POST /stripe/webhook` |

### Stripe Premium

In Stripe, create a webhook endpoint at `https://<express-host>/api/stripe/webhook` and subscribe to `checkout.session.completed` and `checkout.session.async_payment_succeeded`. Set `STRIPE_WEBHOOK_SECRET` to the signing secret for that endpoint. For local testing, run `stripe listen --events checkout.session.completed,checkout.session.async_payment_succeeded --forward-to localhost:8000/api/stripe/webhook` and use the signing secret printed by the CLI.

Only a signed, paid Checkout event grants `PREMIUM_ACCESS_DAYS` days of access (default `30`, allowed range `1`–`365`) once per session. The return page checks the stored payment using `POST /api/vendor/subscription/confirm`; sending `{}` checks the vendor's last Checkout. If Stripe hasn't delivered the event yet, the page shows a pending state.

There is no automatic renewal. After access expires, the restaurant returns to Free and only its first three approved items remain active. Existing recurring accounts can still cancel renewal.

The dashboard overview returns `activityStart` and activity counts keyed by UTC date (`YYYY-MM-DD`). Dates with no activity are omitted; the client fills their counts with zero. Order details return status and timestamps. Subscription responses use the plan values `free` and `premium`.

### Search and sorting

`GET /api/menu?search=margherita&location=Dhanmondi&sort=price-asc` returns matching approved, active items. `search` matches the item name, `location` matches the area or city, and `category` matches the stored category name. Sort by `price-asc`, `price-desc`, or `newest`. `featured=true` returns up to six items and prioritizes restaurants with current Premium access.

The admin dashboard searches and filters the user and menu lists in the browser.

### JWT verification

The Next.js `/api/dashboard/*` proxy checks the Better Auth session from the request cookies, obtains a short-lived JWT, and forwards it as `Authorization: Bearer <token>`. Express verifies the signature using the Better Auth JWKS at `/api/auth/jwks`, checks the issuer, audience, and expiration, and looks up the current role and block status in MongoDB. Protected routes return `401` for a missing or invalid token, `403` for insufficient permissions, and `404` for missing or out-of-scope resources. `409` indicates a conflicting action such as a duplicate order or the Free plan's menu limit.
