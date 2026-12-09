# Tent Rental Billing

Billing and stock app for a tent and décor rental business. It has two logins:

- **Staff / Biller:** picks rental dates, sees how many of each item are free for the whole period, adds them to a cart (capped at what's free), checks out and downloads the bill as a PDF. Can also view, edit, cancel or mark bills returned.
- **Owner:** everything staff can do, plus live stock (in godown and out on rent), overdue bills, all bills, items and prices, business details on the bill, and both logins.

Stack: Node.js + Express, PostgreSQL, vanilla JS frontend, jsPDF.

## How stock is counted
- A booked item stays out until its bill is marked **Returned**.
- An overdue bill that hasn't been returned keeps blocking stock up to today.
- A **Cancelled** bill frees its items straight away.
- The server re-checks stock inside a locked transaction on every save, so two billers can't book the same items at once.

## Run locally
```bash
npm install
DATABASE_URL=postgresql://user:pass@localhost:5432/tent JWT_SECRET=anything npm start
# open http://localhost:3000
```
On first start the server creates the tables (`db/schema.sql`), the two logins and 12 sample items. Set `SEED_SAMPLE_ITEMS=false` to skip the samples.

**First logins:** `owner` / `owner123` and `staff` / `staff123`. Change both straight away in **Owner → Settings**.

## Environment variables
| Name | Purpose |
|---|---|
| `DATABASE_URL` | PostgreSQL connection string |
| `JWT_SECRET` | Long random string used to sign login sessions |
| `NODE_ENV` | `production` on the server (secure cookies) |
| `APP_TZ` | Time zone for "today" (default `Asia/Kolkata`) |
| `PGSSL` | Set to `require` to force SSL to the database |
| `DB_SCHEMA` | Schema for the app's tables (default `public`; use e.g. `tent` to share a database with other projects) |

## Deploy (Render + Supabase)
- **Database:** a Supabase project. Use its **Session pooler** connection string (Connect → Session pooler); Render can't reach Supabase's direct IPv6 address.
- **App:** a Render web service from this repo. Build `npm ci`, start `npm start`, and set `DATABASE_URL`, `JWT_SECRET` and `NODE_ENV=production`.

`render.yaml` is also included if you'd rather keep the database on Render.

## Database tables
`users`, `settings`, `items`, `bills`, `bill_lines`. See `db/schema.sql`.
