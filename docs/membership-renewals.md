# Membership renewal operations

The existing Render web process checks the queue at startup and every five minutes. It must stay awake. No separate worker, payment mandate, automatic extension, WhatsApp account or new service is required. ZeptoMail usage counts against the existing account. Delivery volume depends on enabled milestones and renewals.

## Before release

1. Use a staging database and a dedicated test mailbox. Set RENEWAL_TEST_EMAIL only in non-production environments. Set MAIL_DRIVER to zeptomail for SMTP or zeptomail_api for HTTP with the existing server secrets. The renewal path never falls back to another provider. Outside production, renewal email requires the override and in-app sends are simulated. Run Jest with NODE_ENV=test, MAIL_DRIVER=log and PAYMENT_GATEWAY=mock.
2. Confirm MongoDB 5.0 or later for the dashboard aggregation. Normal model initialization adds subscription indexes and creates the renewaldeliveries collection. Verify both key and slot are unique before enabling traffic. No existing records need rewriting. Existing pre_N and post_N markers suppress matching automatic milestones.
3. Review automation in Gym Settings before rollout. Existing gyms retain enabled reminders with email, local 09:00, Asia/Kolkata unless set otherwise, and offsets 7, 3, 1, 0, -3, -7. A legacy first offset replaces 7. Negative offsets also apply to an unpaid renewal request measured from its creation. One reminder per member, channel and local calendar date is shared by automatic and manual sends. A separate confirmation is keyed by activated subscription. Members must have an active account. A gym mute and personal preferences apply to both manual and automatic reminders. The automation toggle only controls scheduled messages.
4. Check a canary gym with a verified test member, an early renewal and a cancelled subscription. Check queue depth and provider acceptance before widening rollout. The scheduler uses local calendar dates and skips stale milestones after downtime. Confirmation discovery looks back 24 hours. A process unavailable for a whole local day misses that day's notices.

## Monitoring and recovery

Inspect renewaldeliveries scoped by gym, member and scheduledAt. Each record is both a job and an attempt log. The scheduler claims up to 100 records per drain, twice per tick. Expired checking leases are reclaimed. A temporary rejection gets up to three retries after 5, 15 and 45 minutes. Review failed records and unknown outcomes, including sending leases older than 15 minutes. Reconcile unknown outcomes with the provider before any manual follow-up. Do not delete keys or automatically replay them. Accepted and deliveredAt indicate provider handoff, not inbox delivery. No delivery webhook is assumed. Simulated records are development-only.

To pause automatic processing disable automatic reminders in Gym Settings. To stop all renewal delivery during an incident, stop the scheduler process and inspect queued records before restarting. Do not run the legacy expiry scheduler alongside the new one. Preserve the ledger across restarts.

## Owner API

All routes use the existing authenticated gym owner context under /api/v1. The owner cannot select another gym.

- GET /memberships/renewals accepts q, page (20 per page) and filter (all, active, week, three, today, expired, pending, renewed). Metrics cover the whole gym. Membership status is by local end date inclusive. Pending counts the newest unpaid subscription for a member with prior membership. Renewed counts members with a subsequent activated term this month, using creation time for historical rows without activatedAt. Conversion uses distinct members whose previous term ended or ends this month and has a successor, divided by that group plus members still due through today. The rate is null for an empty cohort.
- POST /memberships/renewals/{subscriptionId}/send queues eligible channels. A successful response acknowledges queueing only.
- PATCH /memberships/renewals/{memberId}/preferences accepts a boolean muted.
- PATCH /gyms/{gymId}/settings accepts timezone and reminders with enabled, email, followUp, time (HH:mm) and days (up to 20 signed integers from -60 to 60).
- Existing owner subscription and payment APIs remain responsible for creating and activating terms. Emails direct members to the gym desk. No public payment token is issued.
