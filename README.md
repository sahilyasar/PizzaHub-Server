# PizzaHub Server

Express and MongoDB API for PizzaHub, a pizza ordering and delivery platform. The [Next.js client](https://github.com/sahilyasar/PizzaHub-Client) hosts Better Auth and its database adapter. The [Express server](https://github.com/sahilyasar/PizzaHub-Server) uses `jose` to verify Better Auth JWTs against the client's published keys.

## Run locally

1. Install dependencies with `npm ci` in each repository.
2. Set `MONGODB_URI` in both apps. Use the same MongoDB replica set or Atlas cluster (`PizzaHub` database); menu approval and order creation use MongoDB transactions.
3. Set `BETTER_AUTH_URL` in both apps to the client origin (e.g. `http://localhost:3000`). In the client, also set `BETTER_AUTH_SECRET`, `PIZZAHUB_SERVER_URL` (e.g. `http://localhost:8000`), and `IMGBB_API_KEY`. Set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` to enable Google sign-in. The server accepts `PORT` (default `8000`).
4. Run `npm run dev` in both repositories. Use `npm start` to run the Express server without watch mode.

## API

All Express routes below are under `/api`. Send JSON objects for `POST` and `PATCH`; cancel an order with an empty object (`{}`). For image uploads, send multipart form data with the `image` field to the **Next.js** `POST /api/dashboard/upload` route. Use the returned URLs in the `images` array when submitting menu items.

| Access | Routes |
| --- | --- |
| Public | `GET /menu` |
| Any signed-in role | `GET /menu/:id`, `GET/PATCH /profile` (alias `/me`), `GET /overview` |
| Customer | `GET /customer/overview`, `GET/POST /customer/orders`, `GET /customer/orders/:id`, `PATCH /customer/orders/:id/cancel`, `GET /customer/favorites`, `PATCH /customer/favorites/:id` |
| Vendor | `GET /vendor/overview`, `GET/POST /vendor/items`, `GET/PATCH/DELETE /vendor/items/:id`, `PATCH /vendor/items/:id/availability`, `GET /vendor/orders`, `GET/PATCH /vendor/orders/:id`, `GET /vendor/subscription`, `POST /vendor/subscription/checkout`, `POST /vendor/subscription/cancel` |
| Admin | `GET /admin/overview`, `GET /admin/users`, `GET /admin/users/:id`, `PATCH /admin/users/:id/block`, `GET /admin/items`, `GET/PATCH/DELETE /admin/items/:id`, `GET /admin/transactions` |

Vendor and admin menu routes also have `/vendor/menu` and `/admin/menu` equivalents; use `PATCH /admin/menu/:id/status` to moderate an item. Use `PATCH /vendor/orders/:id/status` as an alias for the vendor order update.

### Stripe Premium

Set `STRIPE_SECRET_KEY`, `STRIPE_PRICE_ID` (a recurring price), and `STRIPE_WEBHOOK_SECRET` in the Express environment to enable Checkout. Point Stripe at `POST /api/stripe/webhook` and subscribe to `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.expired`, `customer.subscription.updated`, and `customer.subscription.deleted`. Premium is activated after a signed, paid Checkout event. Cancelling renewal keeps access until the end of the billing period.

The dashboard overview returns `activityStart` and activity counts keyed by UTC date (`YYYY-MM-DD`). Dates with no activity are omitted; the client fills their counts with zero. Order details return status and timestamps. Subscription responses use the plan values `free` and `premium`.

### Search and sorting

`GET /api/menu?search=margherita&location=Dhanmondi&sort=price-asc&page=1&limit=12` returns a page of approved, active items and an `X-Total-Count` header. `search` matches the item name, `location` matches the area or city, and `category` matches the stored category name. Sort by `price-asc`, `price-desc`, or `newest`. `featured=true` prioritizes restaurants with current Premium access and defaults to six items per page. Admin user search accepts `search` and `role`; admin item search accepts `search`, `category`, `location`, and `status`.

### JWT verification

The Next.js `/api/dashboard/*` proxy checks the Better Auth session from the request cookies, obtains a short-lived JWT, and forwards it as `Authorization: Bearer <token>`. Express verifies the signature using the Better Auth JWKS at `/api/auth/jwks`, checks the issuer, audience, and expiration, and looks up the current role and block status in MongoDB. Protected routes return `401` for a missing or invalid token, `403` for insufficient permissions, and `404` for missing or out-of-scope resources. `409` indicates a conflicting action such as a duplicate order or the Free plan's menu limit.
