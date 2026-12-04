# PPM Production Item Tracking MVP

A small full-stack app for the four-screen shop-floor tracking MVP. The browser loads live rows from the existing Supabase PostgreSQL database, while the Node server performs parameterized SQL queries and transactional activity writes against the `ppm` schema.

## Included behavior

- Employee selector backed by `ppm.employee` (Shop-Floor Operator rows only).
- Production-item lookup by exact barcode or numeric `ProductionItemID`.
- Live product, production order, customer allocation, routing, operations, and activity data.
- One current routing step at a time; the server checks route membership, prior-step completion, duplicate/active work, order status, and employee assignment.
- Start inserts an `OPERATION_ACTIVITY` row with `AttemptNo = 1`, `StartTime`, and `ActivityStatus = 'In Progress'`.
- Finish updates that same activity row with `EndTime` and `ActivityStatus = 'Finished'`.
- Starting the first unit transitions a `Planned` or `Released` order to `In Progress`. The app does not mark an order complete automatically.
- Inline success and blocked-action messages include the generated activity ID and attempt number.

`ActivityStatus` is a varchar in the ERD. This MVP uses the values `In Progress` and `Finished`. The app does not create schema objects or change constraints.

## Prerequisites

1. Create the schema and run the existing master-data/order seed SQL.
2. Run the demo seed SQL at `/Users/nadiaquek/Documents/Codex/2026-12-03/how/outputs/ppm_demo_seed.sql` so the employee selector and barcode/item-ID lookup have records.
3. Get the PostgreSQL connection string from the Supabase Dashboard's **Connect** dialog. Use a connection string appropriate for a long-running server. If the direct endpoint cannot be reached from the host, use the Supabase session pooler connection string shown there. Keep the password URL-encoded if it contains reserved characters.

This app uses a direct PostgreSQL connection, so `ppm` does not need to be added to Supabase's Data API exposed schemas. SQL explicitly qualifies tables as `ppm.<table>`.

## Run locally

From this directory:

```sh
cp .env.example .env.local
```

Put your actual connection string in `.env.local` as `DATABASE_URL`. Do not commit that file or share its value. Then run:

```sh
npm install
npm run dev
```

Open `http://localhost:3000`. `npm start` runs the same server without file watching.

## Deploy to Railway

1. Push this app directory to a GitHub repository, or set Railway's service root directory to `ppm-tracking-app` if it is inside a larger repository.
2. Create a Railway service from the repository.
3. Add `DATABASE_URL` in the Railway service's Variables using the Supabase connection string. Keep the secret in Railway; it is read only by `server.js`.
4. Set the start command to `npm start` if Railway does not detect the package script. The server listens on `0.0.0.0` and Railway's `PORT` variable.
5. Deploy and open the Railway-generated domain.

## Demo and access note

The employee selector is for activity attribution; it is not authentication. The API routes are not protected by a sign-in flow because authentication is outside the agreed MVP. Treat this deployment as a classroom demo and do not expose production data or leave the public demo open for untrusted use. For a real deployment, add authentication and a restricted database role before public use.

## Known MVP decisions

- Employee lookup by barcode/ID is read-only; only Start and Finish write records.
- The same selected operator must start and finish an activity.
- A started operation cannot be skipped; the app chooses the current step from `ROUTING_STEP.SequenceNo` and activity rows.
- Rework attempts, inspection outcomes, defects, history, physical locations, and work centers are not implemented.
- The status transition to `In Progress` is performed when the first unit starts. Completion status for the overall order needs an agreed aggregate rule and is not automated.
- `PRODUCTION_ITEM` must contain one row per individually tracked unit for the seeded order quantities. The demo seed script creates those rows based on `PRODUCTION_ORDER.QuantityPlanned`.
