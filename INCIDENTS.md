# Lead Desk incidents

Each problem below has the same shape: how I found the cause, what
caused it, how I fixed it, and the test that proves it. The tests are
in `test/incidents.test.js`. I wrote them first and checked that all
six failed before the fixes and pass after them.

## 1. Late night leads missing from the morning summary

How I found it: I read `server/lib/digest.js`. The end of the summary
window had the IST offset (`+05:30`) and the start did not. A date
string with no offset is read in the server's own timezone. The README
says the API runs on AWS Lambda, and Lambda always runs in UTC, even
in the Mumbai region. So the window started at midnight UTC, which is
5:30 am IST.

Cause: leads created between 12:00 am and 5:29 am IST fell before the
start of the window, so the 9:00 am summary never included them.

Fix: pin the start of the window to IST as well:
`new Date(ymd + 'T00:00:00+05:30')`. One line, and the window no
longer depends on the server timezone.

Test: a lead at 1:00 am IST yesterday is counted when the digest runs
at 9:00 am IST today, and the window start is exactly IST midnight.

## 2. Leads today counter drops to zero on the live site

How I found it: in `server/app.js` the counter was a variable in
server memory, increased on each new lead. The README says Lambda
runs several copies of the API at once and shuts idle copies down.

Cause: each copy has its own counter starting at zero. A request that
lands on a fresh copy shows zero, and copies disagree with each other.
On a laptop there is one copy that stays alive, so it looks fine.

Fix: delete the memory counter. `GET /api/stats` now counts leads in
the database whose `created_at` falls inside today in IST. Every copy
reads the same database, so every copy gives the same answer.

Test: leads inserted directly in the database, as another server copy
would have created them, are counted correctly, and yesterday's lead
is not counted.

## 3. Leads list takes several seconds

How I found it: `GET /api/leads` loaded all leads, then for each lead
ran two more queries, one for the owner name and one for the notes
count. That is 1 + 2N queries. The README says every hosted database
query is a network round trip of about 10 ms, so 400 leads means
about 800 extra queries and several seconds.

Cause: the classic N+1 query problem. The work grows with the number
of leads instead of staying constant.

Fix: one query with two LEFT JOINs. `users` gives the owner name and
`notes` with `COUNT` and `GROUP BY leads.id` gives the notes count.
The response shape is unchanged.

Test: with 20 leads the list route prepares at most 3 queries in
total (one for the signed in user, one for the list), and the owner
name and notes count values are correct.

## 4. Sales manager can see Accounts team leads

How I found it: `server/lib/access.js` says in its comment that a
manager sees every lead in their team, but the code returned
`1 = 1` for managers, the same as admin. I also checked the lead
detail and add note routes and found they had no scope check at all,
so any signed in user could open any lead by guessing its id.

Cause: the manager rule was coded as "see everything", and the
detail routes never applied the scope.

Fix: a manager's scope is now `leads.team = ?` with their own team.
The detail and add note routes use the same scope, and a lead outside
the scope returns 404, the same as a missing lead, so its existence
is not revealed. Admin still sees everything and member scope is
unchanged.

Test: a sales manager's list contains no accounts leads, opening an
accounts lead by id returns 404, adding a note to it returns 404, and
the admin still sees both leads.

## 5. Notes empty after the latest migration

How I found it: migration `003_notes_content.sql` adds the `content`
column and then copies `body` into it `WHERE content IS NOT NULL`.
A new column starts as NULL for every existing row, so the condition
matches nothing and the copy never happens. The lead detail route
reads `content`, so every old note shows up empty. The data itself
was never deleted; it is still in `body`.

Cause: one wrong word in the backfill condition. It should have been
`IS NULL`.

Fix: migrations 001 to 003 already ran in production and the runner
never runs them again, so editing 003 would change nothing live. I
added migration `004_notes_backfill.sql` that copies `body` into
`content` where `content` is null. New notes already write both
columns, and I updated the seed script to do the same.

Test: a legacy note with only `body` filled, with the 004 record
removed from `schema_migrations` to simulate production before the
fix, shows its text again after running the migrations.

## 6. Thank you message twice, lead twice

How I found it: the enquiry form already sends a `submission_id`
that stays the same until a submit succeeds, so a double tap sends
the same id twice. But the server never checked it, there was no
unique constraint, and the thank you email was sent before the lead
was inserted. So every tap created a lead and an email.

Cause: the duplicate protection existed on the client but the server
ignored it.

Fix: three small layers. The server checks for an existing lead with
the same `submission_id` and returns it without emailing again. The
lead is inserted first and the email is sent only for a new lead.
Migration `005_submission_unique.sql` removes exact duplicate
submission rows created before the fix, keeping the earliest, and
adds a unique index on `submission_id` so two taps at the same
moment cannot both insert; the losing request returns the winning
lead.

Test: posting the same `submission_id` twice at the same time returns
the same lead id both times, with one lead row and one email in the
outbox.
