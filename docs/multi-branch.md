# FITZENIX multi-branch operations

## Architecture and impact

A gym remains the tenant for members, subscriptions, invoices, payments, expenses, attendance, enquiries and notifications. Each organization has the same ObjectId as its primary Gym. A primary without organization metadata works as a one-location business. Membership, payment and invoice identifiers are preserved. Organization records are associated by migration or when a second location is created. The owner account stays at the primary gym. No new account or database is required per location.

The primary gym controls SaaS access. Child locations inherit its billing rules, including plan features and the existing per-gym member quota. They do not receive a separate trial or subscription. Existing payment gateways and prices are unchanged. The previous reminder scheduler still runs once per membership and channel, with the issuing branch's local calendar, name, contact details and email accent. A branch's membership plans remain local unless the owner shares one. Sharing makes it available for sale at the currently active sibling branches. Repeat sharing after opening a new branch. Stop sharing prevents new sales there without changing purchased terms. Shared plans can only be edited at their original location.

The backend accepts an optional X-Branch-Id on authenticated operational requests. Missing means the user's original gym. Owners can select their own active locations. Trainers and staff retain their original role and require an explicit employee assignment for additional locations. Manager is a staff assignment for one location with permission to see its performance and edit its hours. It does not grant billing, refunds, organization administration or ownership. Members remain in their primary gym. Organization-wide views query authorized gym IDs on the server and do not create a writable tenant called all.

Web uses the owner header and /owner/branches. The selection is scoped to the signed-in account and browser tab. Selecting a location reloads the dashboard. All Branches is read-only. Select a location first to add, edit, share, assign, transfer or mute reminders. Use the selected location's Settings for contact, hours, branding and reminder rules. Change to another branch before deactivating the current one.

Android uses the existing role navigator, API client, MMKV and React Query. Switching cancels outstanding queries, clears memory and persisted caches and remounts the role navigator. The scanner sends the original version 1 QR payload. A visit away from home requires an active, explicitly authorized term and an eligible location in the same organization. The actual location and membership reference are saved. The existing static QR identifies the gym and is not proof of physical presence. No new native dependency is required.

## Environment

Configure positive integers up to 100 in the backend environment. Each unset limit allows three locations including the main gym. An invalid explicit limit falls back to one. The count includes the primary and inactive locations. Deactivation preserves the reserved slot. A reduction blocks new branches without removing existing ones. No new prices are defined.

- BRANCH_LIMIT_STARTER
- BRANCH_LIMIT_GROWTH
- BRANCH_LIMIT_PRO
- BRANCH_LIMIT_TRIAL
- BRANCH_LIMIT_LEGACY for active customers without a plan

For isolated QA only, set BRANCH_LIMIT_TRIAL=3 to exercise a three-location organization. Avoid changing production entitlements during testing.

Use MongoDB 5.0 or later with replica-set or sharded transaction support for member and lead transfers. A standalone server cannot perform these transfers. No additional paid service is provisioned. More branches increase database, Render and ZeptoMail use. Check existing plan capacity before enabling. A topology or capacity upgrade may incur cost and requires separate approval.

## Migration

Use a backup and an isolated restored database first. Install the existing backend dependencies and confirm MONGO_URI targets the intended database. Run these from Backend. Dry run is the default. No customer records are copied or deleted.

```powershell
npx tsx src/scripts/migrate-branches.ts --dry-run
```

Resolve owner mismatches, orphaned branches and inconsistent organizations before applying. Review invalid, scanned and changed. The script returns a nonzero exit code for validation failures. Only after explicit authorization for the intended database run the apply command. Apply can partially succeed. Rerun after correcting errors. Unique organization and branch-slot indexes protect against duplicates.

```powershell
npx tsx src/scripts/migrate-branches.ts --apply
npx tsx src/scripts/migrate-branches.ts --dry-run
```

Expect changed=0 and invalid=0 after a successful apply. Validate original gym IDs, subscription dates, invoices, payment amounts and login on a sample before and after. Verify unique indexes on organizations.primaryBranch, gyms.branchCode, gyms.organizationId + branchSlot and attendance visitKey. The latter indexes only new visit keys. Check both unique delivery indexes from the renewal release.

## API reference

Authenticated routes are under /api/v1/branches. All updates are restricted to owners except the explicitly assigned manager hours operation.

| Method | Path relative to /branches | Purpose |
|---|---|---|
| GET | / | Home, authorized locations, organization and owner limit |
| POST | / | Create with name, optional address, phone, email and settings |
| GET | /performance | Optional branch, from and exclusive to timestamps |
| GET | /directory | q, role member or employee, page of 30 |
| PATCH | /:id | Profile and settings |
| PATCH | /:id/status | active boolean |
| PATCH | /:id/hours | workingHours with open and close |
| PATCH | /:id/team | userId and assignment employee, manager or remove |
| PATCH | /:id/plans | planId and enabled |
| PATCH | /:id/access | memberId, destination and enabled for this term |
| POST | /:id/transfer | memberId and destination |
| PATCH | /:id/leads | leadId, destination and nullable assignedTo |

Use existing operational routes with X-Branch-Id for the selected gym. Transfers require resolved active terms, pending subscriptions, pending payments and open visits. No entitlements are moved. The original subscription and invoice stay in their issuing branch. A transfer updates primary gym and tenure, clears trainer assignment, supersedes pending transfer requests and records the actor and effective time. Lead transfers require CRM entitlement and reject converted leads. Inspect branchaudits and gymtransfers for history.

## Metrics

Snapshots use the existing gym dashboard for current counts, today's attendance, monthly net revenue and pending payments. Renewal conversion uses the Priority 1 local expiry cohort. Range metrics use UTC dates, inclusive from and exclusive to, defaulting to month-to-date. Payments are integer paise, excluding platform charges, using paid status and paidAt and subtracting refunded status by updatedAt. Trends group that same calculation by UTC month. Best branch ranks range revenue. Current member counts use one home gym per user. Joins use original account creation time at the current home, not a second registration for a transfer. Attendance counts visits at the actual location. Renewals count subsequent activated terms within the same branch. Lead conversions count currently converted enquiries created during the range. Historical inactive branches remain reportable.

## Release and rollback

1. Back up and validate staging. Run backend Jest with NODE_ENV=test, MAIL_DRIVER=log and PAYMENT_GATEWAY=mock. Test the web and Android clients against staging with two owners. Verify denial of a foreign branch, invalid selection recovery, manager revocation, cache clearing, QR eligibility, email routing and payment isolation.
2. Review the approved entitlements. Keep limits at one while upgrading all backend instances. Do not mix old API instances that ignore the selection header with branch-aware clients.
3. Verify preflight for X-Branch-Id, run the authorized migration and confirm indexes. Release the frontend and signed Android build after QA. Enable additional locations only for the approved tiers. Monitor authorization failures, report latency, delivery backlog, transfer errors and unique index conflicts.
4. To stop new creation set limits to one. Keep the branch-aware backend serving any existing additional branches. Roll clients back to primary-only operation if needed. Do not revert to an API that ignores X-Branch-Id while branch clients are active. Leave organization links and historical records intact. Do not drop indexes, merge transactions or restore a backup over ongoing writes. Reconcile any interrupted transfers using their audit and tenure records before retrying.

## Mobile branch switcher

Run npm run dev from Backend. Use a development database because records persist.
One login keeps its primary gym. Owners can create additional gyms from the
branch switcher. Super admins can also use POST /gyms with an existing ownerId.
Neither path replaces the original gym or creates another account.

In the mobile app, tap the building in the bottom bar or More > Branches.
Owners use Manage to create locations, edit their details, assign staff or
transfer members. Reports shows individual and consolidated performance.
Switch selects an active location. Assigned trainers and staff only see their
authorized locations. Members stay in their home gym.

Switching restores the active tab at its root and discards the prior
location's detail screens. The API validates X-Branch-Id for operational
requests and GET /billing/status. Status retains the organization's plan
and returns usage for the authorized location. Checkout stays organization-wide.
