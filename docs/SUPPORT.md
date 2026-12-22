# Voluntary support

The public profile defaults to https://ko-fi.com/andeninfinito. Set `KOFI_URL` to override it or an empty string to disable the link. Choose EUR in Ko-fi. Connect PayPal or Stripe there. Without a profile the dialog shows a coming-soon message. Share `/es?apoyar` or `/en?apoyar`. Keep the monthly goal and bilingual cost estimates in `support-goal.ts` and the support component respectively in sync.

## Optional automatic progress

1. Run [setup-support.sql](../scripts/setup-support.sql) once as the database owner. Set a random password privately via psql with `\password atodotren_support`. Grant CONNECT for this database if revoked from PUBLIC. Keep the existing train reader unchanged.
2. In Vercel production only, store `KOFI_DATABASE_URL` for this new login (TLS, no SSL query parameters) and `KOFI_VERIFICATION_TOKEN` from the Ko-fi webhook settings as sensitive server variables. Redeploy. Never use an owner or worker connection.
3. Point Ko-fi at the canonical HTTPS origin followed by `/api/support` without redirects. Use separate credentials and storage for staging. The verified Ko-fi sample with transaction ID `00000000-1111-2222-3333-444444444444` returns HTTP 200 without writing to storage. This checks delivery and token verification only. In staging, replay a EUR donation with a unique ID and verify GET returns its cents once.
4. Only EUR Donation and Subscription events count. Public progress is capped at the monthly goal. Full contributions remain recorded in their original month. The total is gross before fees, with no automatic refund reconciliation or backfill. The Madrid calendar month is derived from payment time. The CDN can lag by one minute. No scheduled reset is needed.

The database stores only the payment ID digest, month and cents. Never log request bodies. The support login can insert and read the current aggregate, not read individual rows. If storage is unavailable the dialog retains the budget and link. Remove the webhook and server variables to disable tracking.
