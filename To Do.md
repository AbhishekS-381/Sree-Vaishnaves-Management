# To Do

## Operational — required once per environment
- [ ] **Ensure `JWT_SECRET` is set in every environment.** Without it `signToken` throws and **login fails at runtime** (the `login` action has no catch around it). It was missing from the local `.env` and has been added for development; verify production has its own distinct secret in Railway env vars.

## High priority — product
- [ ] **Run the spec for the POS UI improvements.**
- **Publish the managed menu to the public website.** The marketing site at `/` renders a **static, hardcoded** menu section, while the real catalog lives in the database + per-branch overrides. Every price change must currently be made twice, and the public site can silently drift from reality: wire the website menu to the managed catalog (e.g. ISR/static regeneration reading the catalog at build time).

## High priority — architecture & scale
- [ ] **Plan multi-service architecture** separating:
  - Core management portal (own service)
  - POS system (fully separate service)
  - Static/marketing sites (separate service)
  - Upcoming AI orchestrator (separate service)
- [ ] **Performance improvement 2.0 for full-scale POS handling** — covering rate limiting, QA, load testing, and data retention policies.
- [ ] **DB connection pooling** — evaluate and implement proper pooling (e.g. PgBouncer / managed pooler) for multi-service and full-scale POS workloads.

## Security / hardening (priority)
- Enforce password complexity on user creation/login (currently only non-empty is required).
- Decide on rate-limiter behavior under DB failure (it currently **fails open**).

## Feature gaps (previously deferred)
- Generate and print individual **PDF salary slips**.
- **Export**: Excel monthly dump and/or a full "data dump" action (CSV export exists in Reports, and now in Menu).
- Link **menu items to inventory** items for ingredient/cost tracking (menu now carries `costPrice`, so food-cost % works today without a recipe BOM).
- Expand the **audit log** coverage and add a read-only audit UI. (Menu is now fully audited; other modules remain partial.)
- Surface **menu price history** in the UI — price change events are audited to the `menu_price_history` PostgreSQL table but have no dedicated viewer UI yet.

## Explicitly out of scope (decided 2026-09-30)
- Combos / thali composition, add-ons / modifier groups, tax class / HSN / short codes, recipe-level inventory BOM, and scheduled (effective-dated) pricing.

## Testing
- Unit (Vitest) and integration (Playwright) suites exist with coverage thresholds configured and currently **passing**. Keep coverage green as features change; expand Playwright scenarios beyond the current EOD smoke tests — especially menu item edit, bulk repricing and branch cloning.

## Ideas / Backlog
- Enhanced authorization (granular role-based permissions per station/action)
- Delivery tracking & online order integrations
