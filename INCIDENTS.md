# Incident Analysis and Fixes

This document describes the six reported issues, their root causes, implemented fixes and regression coverage.

## 1. Daily Digest Missing Late-Night Leads

**Problem**

Some leads submitted late at night were missing from the following morning's daily summary.

**Root Cause**

The digest date boundaries depended partly on the server's local timezone. The production environment could run in UTC while the business operates using Indian Standard Time (IST).

**Fix**

Updated the digest window calculation to use explicit IST boundaries (`+05:30`) for both the start and end of the previous calendar day.

**Regression Test**

Added a test that verifies the complete IST date range while the server timezone is UTC.

---

## 2. Leads Today Counter Inconsistency

**Problem**

The live application sometimes displayed zero for today's lead count, even though leads existed.

**Root Cause**

The counter was maintained in application memory. In a serverless environment, different application instances do not share the same in-memory state.

**Fix**

Removed the process-local counter and calculated the count directly from the database using the current IST day range.

**Regression Test**

Added a test that creates a lead in one application instance and verifies that another instance using the same database returns the correct count.

---

## 3. Slow Leads List

**Problem**

The leads list became slow when retrieving a few hundred records.

**Root Cause**

The API performed additional database queries for every lead to retrieve its owner name and note count. This resulted in an N+1 query problem.

**Fix**

Optimized the query using a `LEFT JOIN` for owner information and a SQL subquery for note counts. The required information is now retrieved in one database query.

**Regression Test**

Added a test with 50 leads that checks the response and verifies that the endpoint uses a fixed number of database queries.

---

## 4. Sales Manager Could Access Accounts Leads

**Problem**

A manager could access leads belonging to another team through lead details and notes endpoints.

**Root Cause**

The access scope for managers was not properly restricted by team, and individual lead endpoints did not consistently enforce the user's access scope.

**Fix**

Updated the access rules so that:

- Admins can access all leads.
- Managers can access leads belonging to their own team.
- Members can access their team's unassigned leads and leads assigned to them.

Applied the access scope to lead listing, lead details and note creation endpoints.

**Regression Test**

Added tests verifying that a sales manager cannot view or add notes to an accounts team's lead, while access to their own team's leads remains available.

---

## 5. Existing Notes Appeared Empty

**Problem**

Existing notes displayed empty content after the database migration.

**Root Cause**

Migration `003_notes_content.sql` contained an incorrect condition:

```sql
UPDATE notes SET content = body WHERE content IS NOT NULL;
```

Newly added content fields were `NULL`, so existing notes were not backfilled.

**Fix**

Added migration `004_backfill_note_content.sql`:

```sql
UPDATE notes
SET content = body
WHERE content IS NULL;
```

The original migration was preserved, and the correction was added as a new migration.

**Regression Test**

Added a migration test that verifies existing note content is restored and existing non-null content is not overwritten.

---

## 6. Duplicate Leads and Thank-You Emails

**Problem**

Some users received duplicate thank-you messages, and the same enquiry appeared more than once.

**Root Cause**

Repeated form submissions could reach the backend before the client received a response. The backend did not enforce uniqueness for submission IDs.

**Fix**

Added migration `005_unique_submission_id.sql` to create a partial unique index on non-null submission IDs.

Updated the lead creation endpoint to:

- Insert the lead before sending the thank-you email.
- Ignore repeated submissions with the same submission ID.
- Return the existing lead for duplicate requests.
- Send the thank-you email only when a new lead is created.
- Continue allowing requests from older clients that do not provide a submission ID.

**Regression Test**

Added a concurrent request test verifying that two requests with the same submission ID create only one lead and one thank-you email.

---

## Verification

The automated test suite was run after implementing the fixes.

```text
Tests: 10
Passed: 10
Failed: 0
```

The frontend production build was also verified successfully.
