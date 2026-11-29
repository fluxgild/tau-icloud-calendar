# iCloud Calendar Sync

Two-way sync between your **iCloud calendars** and **Tau schedules**: a new, edited or
deleted event on either side reaches the other side on the next sync.

## Before you start

You need an **app-specific password** (not your Apple ID password):

1. Open <https://account.apple.com> and sign in with your Apple ID.
2. Go to Sign-In and Security → App-Specific Passwords, and create one named `Tau`.
3. Copy the 16-character password — you will paste it into the plugin settings.

> That password only grants access to your iCloud Calendars and can be revoked on the same
> page at any time. The plugin hands it to **system secure storage** (the macOS Keychain /
> Windows Credential Manager layer, the same place Tau keeps its own sign-in). It is never
> uploaded and never synced to your other devices. The plugin's own data file only holds a
> masked account name and the sync mapping.

## Getting started

1. Open Settings → Plugins → iCloud Calendar Sync. The first time, Tau asks whether the
   plugin may run its local backend — the connection and the calendar reads and writes need it.
2. Under **iCloud account**, enter your Apple ID (for example `you@icloud.com`) and the
   app-specific password, then press **Connect**.
3. Once connected, pair each Tau calendar with one iCloud calendar under **Calendar pairing**.
   An iCloud calendar can only be paired with one Tau calendar. You can also pair just the
   few calendars you care about.
4. Press **Sync now** in the **Sync** section further down the same page.

After that it syncs on its own: once when you return to Tau, once shortly after Tau starts,
and a few seconds after you stop editing a schedule in Tau. To sync on a fixed interval
instead (say every 15 minutes), change it under **Automatic sync** in the settings.

You can also press **Sync now** at any time. To see what changed and in which direction,
the result lists every event separately.

If you would rather not open the settings page, press `⌘K`, search for
"Sync iCloud Calendar Now" and run it from the command palette — the result arrives as a
notification.

## How it decides what changed

Each sync remembers what both sides looked like when the previous sync finished (a content
fingerprint) and compares again next time:

- Only iCloud changed → Tau is updated.
- Only Tau changed → iCloud is updated.
- Both changed → handled according to Settings → Sync behaviour → When both sides changed:
  - **Use the iCloud version** (default): Tau is overwritten.
  - **Use the Tau version**: iCloud is overwritten.
  - **Keep both**: iCloud gets a second copy, Tau keeps your edit. Neither side loses data.

It deliberately does not compare timestamps: iCloud runs on server time while Tau uses your
computer's clock, so the two always differ by a few seconds, and editing offline for days
before syncing is normal. A fingerprint only answers "did this change?", and conflicts are
left to you instead of being silently overwritten over a few seconds of clock skew.

## Known limitations

- **Repeating events** are expanded into individual events when they are imported into Tau.
  A Tau calendar has no "recurrence rule" field, so editing one occurrence in Tau does not
  change the series, and the original rule in iCloud is left untouched. The plugin treats
  such events as remote-only: it will not overwrite the original rule with a lossy copy.
- **Attendees, organiser, location**: a Tau schedule only has a title, time, all-day flag,
  colour, reminders and notes. The location is folded into the notes (`Location: …`) and
  synced that way; the attendee list is not synced.
- **At most three reminders** (a Tau limit); any extra ones are dropped.
- Each sync covers "N days back and 365 days forward", and the look-back is configurable.
- Desktop Tau only — the CalDAV connection needs the local backend.

## Troubleshooting

**It won't connect and says the password is wrong.**
Make sure you are using the app-specific password (16 characters, like
`abcd-efgh-ijkl-mnop`) rather than your Apple ID password. Accounts without two-factor
authentication cannot use app-specific passwords.

**Duplicate events after syncing.**
The first sync imports the events already in iCloud. If Tau already had an event with the
same title, it is treated as "new in Tau" and pushed to iCloud as well. Pair and sync once,
tidy up the duplicates in Tau, and it will not happen again.

**I changed an event in Tau but iCloud did not change.**
Read the reason on that row of the sync result. Usually the event sits in a read-only
calendar someone shared with you (the settings mark those), or it is a schedule created by
"schedule a to-do" — those are read-only in Tau and the plugin leaves them alone.

**Does it work on mobile?**
No. The plugin needs a local backend to reach iCloud, so it is desktop-only.

## Will sync delete my events?

Not silently. Deletions are handled in three ways:

- **iCloud cannot be read** (offline, expired password, rate limited, unreadable response):
  that calendar is left untouched for the round — nothing imported, nothing deleted — and
  the result says so.
- **Too many deletions**: both the per-round count and the percentage of a calendar can be
  capped in settings. When a run exceeds them it stops and asks before continuing.
- **Deletions are not pushed to iCloud by default**: a fresh install only syncs additions and
  edits both ways. Turn on "propagate deletions" in Sync behaviour if you want Tau deletions
  to reach iCloud.

Switching Apple IDs never carries the previous account's pairing or sync records over, and a
corrupt sync record file is backed up next to the original instead of being treated as empty
(which would create a pile of duplicate events).

## Where the data lives

- **The password**: system secure storage, not a plugin file.
- **Masked account name, calendar pairing, sync records**: the plugin backend's data file on
  your computer.
- The events themselves: your Tau database and your own iCloud account. Nothing is sent to a
  third party.

## Permissions

- `calendar:read` — read Tau calendars and events to compare the two sides.
- `calendar:write` — write iCloud additions and edits into Tau.
- `calendar:delete` — mirror iCloud deletions into Tau.

## Licence

MIT
