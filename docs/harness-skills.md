# Skills of the coding apps: messages

The server asks the local agent which skills Claude Code, Codex, Cursor and Antigravity have on this computer, how two
copies differ, and to change them. Types: `packages/protocol/src/harness-skills.ts`. Code: `packages/coding-agents/src/harness-skills/`.
All names below are invented.

## Rules

- Five control actions: `harness_skills.list`, `.kept` and `.compare` only read, `.apply` writes, `.status` says how that
  ended. They are never tools: a tool call with such a name gets `unknown_tool`, and nothing of it is logged. Nothing from a skill is ever run.
- **The server must say whose computer it is**, and every request carries `owner_id` too. When the two differ, or the
  server did not say it, the answer is `wrong_owner`. See "Whose computer it is".
- The local agent does not log names, texts or the content of requests, and a `request_id` only when it is `lrt_`, `lrt_control_`
  or `lrt_private_` with 32 hexadecimal digits, as the server makes them. Its audit record has only counts and the
  duration, for a change also the action, its state and codes. The server must not log an answer either, and store only
  that of a change.
- They do not wait for other calls, and other calls do not wait for them. An answer that cannot be sent is dropped.
  Changes go one by one, also those of several programs of Clero on the computer.
- The server sends no paths of this computer. It names a copy by the `id` of a place from the list.
- **Nothing happens by itself.** Clero changes a skill, a kept copy or a record only when a request asks for it. What an
  interrupted operation left is read and told, also after a restart, and stays as it is until the person decides.
- Read fields you know and ignore others. `version` changes only when a field gets another meaning.
- An older local agent answers `unknown_message`: "Update Clero on this computer". An older server never asks.

## What the server and the page have to do

The messages below stay as they are from here on. This is the whole list; each point is described further down.

The server:

1. Sends five actions, each only for the owner of the computer: `list`, `kept`, `compare`, `apply`, `status`. Nobody else gets an answer, also no admin.
2. Says whose computer it is, in `connected` and in `heartbeat_ack`, and at once when it changes.
3. Passes `kept` on page by page (`after`, `next`), with `slots` and `leftovers`. It does not collect all pages first: there can be 5,000 copies.
4. Runs `apply` in the background: it gives the page the `operation_id` at once, waits at least 90 seconds for the answer, and
   after that, after a lost connection and after its own restart asks `status` with the same id. It never sends a new id for the same press.
   `not_found` means that nothing was done.
5. Stores of an operation only its answer, for seven days. The computer keeps how each one ended for good, so an older one can still be asked for.
6. Takes `unfinished` as an answer, not as something to wait for, and lets other operations go on.
7. Builds the download of whole packages, on its own host, with the token as described in "The download".
8. Passes on what it does not know: unknown codes, fields and actions. It drops no row without `copies`: with `unfinished` it is the one that matters most.
9. Takes `keep_as_is` and `clear_kept` as actions, `kept` as `[{ "id", "tree" }]`, up to 200, and `operations` with every action about a skill, also `[]`.
10. Logs no names, texts, paths, tokens or answers.

The page:

1. Shows a row with `unfinished` also when nothing is there, says what waits by app (`unfinished.apps`), and offers what "After an interruption" lists.
2. Sends `operations` of the row it shows with each action, `[]` when nothing was open there.
3. Asks before anything of the person's goes, by `details.copies`, and sends the `tree` of each.
4. Has a list of kept copies with their size, `slots`, "Put back", "Clear" with its own question, and "Clear leftovers". A copy that was put back stays in it. It offers no
   clearing for `unfinished: true` (the answer would be `kept_needed`).
5. Matches the results of `clear_kept` by `id`, never by `name`: two copies can have one name, and a note that cannot be read has none.
6. Has a text for every code of the table, and one for those it does not know. New since the first version: `kept_needed`, `helper_missing`, `disk_not_supported`.

## harness_skills.list

```json
{ "type": "control_request", "request_id": "lrt_control_1", "action": "harness_skills.list", "arguments": { "owner_id": 7 } }
```

```json
{
  "type": "control_result",
  "request_id": "lrt_control_1",
  "status": "ok",
  "result": {
    "version": 1,
    "checked_at": "2026-12-29T09:00:00.000Z",
    "duration_ms": 180,
    "platform": "darwin",
    "complete": true,
    "folders": [
      { "id": "agents", "kind": "personal", "apps": ["codex", "cursor", "antigravity"], "path": "~/.agents/skills", "state": "ok", "link": false },
      { "id": "claude", "kind": "personal", "apps": ["claude-code", "cursor"], "path": "~/.claude/skills", "state": "ok", "link": false }
    ],
    "skills": [
      {
        "name": "weekly-report",
        "kind": "personal",
        "plugin": null,
        "copies": [
          {
            "places": [
              { "id": "5b1f0c7e2a9d4c3388e1f0a7", "folder": "agents", "apps": ["codex", "cursor", "antigravity"], "path": "~/.agents/skills/weekly-report", "link": false },
              { "id": "0c9e4d7711aa52b6f3d80e19", "folder": "claude", "apps": ["claude-code", "cursor"], "path": "~/.claude/skills/weekly-report", "link": true }
            ],
            "state": "ok",
            "title": "weekly-report",
            "description": "Writes the weekly report from the tickets",
            "fingerprint": "9f2c1d5e8b7a60314c2d9e8f7a6b5c4d3e2f1a0b9c8d7e6f5a4b3c2d1e0f9a8b",
            "skill_md_hash": "3013fdeb8a11b10b1eb795ec3ae8bfca38f7c26d",
            "files": 4,
            "bytes": 18230,
            "lock": {
              "source": "acme/skills", "source_type": "github", "source_url": "https://github.com/acme/skills.git",
              "skill_path": "skills/weekly-report/SKILL.md", "folder_hash": "a94a8fe5ccb19ba61c4c0873d391e987982fbbd3",
              "installed_at": "2026-05-16T18:17:23.906Z", "updated_at": "2026-05-16T18:17:23.906Z"
            },
            "clero": { "organization_id": 12, "skill_id": "481", "version_id": "9f0c", "installed_at": "2026-12-29T08:00:00.000Z", "changed": false }
          }
        ],
        "chosen_apps": ["claude-code", "codex"],
        "unfinished": { "action": "update", "version_id": "9f0c", "apps": ["claude-code"], "kept": ["a1b2c3d4e5f60718293a4b5c"],
          "operations": ["0f9b2c1e-7d44-4f1b-9a52-3f1f5a0c7e21"],
          "places": [{
            "folder": "claude", "operation_id": "0f9b2c1e-7d44-4f1b-9a52-3f1f5a0c7e21", "action": "update", "apps": ["claude-code"],
            "source": { "skill": { "organization_id": 12, "skill_id": "481", "version_id": "9f0c" }, "from": null, "kept": null }, "kept": ["a1b2c3d4e5f60718293a4b5c"]
          }] }
      },
      {
        "name": "charts",
        "kind": "plugin",
        "plugin": { "name": "office", "version": "2.0.0", "active": true },
        "copies": [
          {
            "places": [{ "id": "77aa52b6f3d80e190c9e4d11", "folder": "claude-code-plugins", "apps": ["claude-code"], "path": "~/.claude/plugins/cache/shop/office/2.0.0/skills/charts", "link": false }],
            "state": "too_large", "title": "charts", "description": "Draws charts", "fingerprint": null,
            "skill_md_hash": "f1d2d2f924e986ac86fdf7b36c94bcdf32beec15", "files": null, "bytes": null, "lock": null, "clero": null
          }
        ]
      }
    ],
    "kept_count": 1,
    "kept_slots": { "used": 1, "limit": 5000 },
    "blocked": null
  }
}
```

**Rows.** One for each folder name and `kind` (`personal`, `plugin`, `builtin`), for plugins also for each plugin.
Places that lead to the same files are one copy. Two copies with other fingerprints: the apps have different versions.
Without a fingerprint compare `skill_md_hash`; when that is equal too, nobody knows.

**`folders`** are the personal ones, also those that do not exist (`missing`) or cannot be read (`unreadable`).
`link`: the folder or one above it is a link, so Clero will not write there. `apps` can be empty: only older
versions of Antigravity read it.

**`apps`** says who reads a place, not who is installed. That is in the answer of `detect_coding_agents`.

**`state` of a copy**

| | |
| --- | --- |
| `ok` | Has a fingerprint |
| `too_large` | More than 5 MB or 300 files |
| `not_read` | More than 500 skills, or 10 seconds are over |
| `clashing_names` | Two files have one name in two forms of Unicode. Some systems keep only one of them |
| `has_links` | There are links among its files. They are not followed: one could lead to a key |
| `broken_link` | The folder is a link that leads nowhere |
| `unreadable` | No rights, or something in it is no plain file |

**`complete`** is `false` when the search itself stopped (10 seconds, 2,000 skills, or 5,000 entries in a folder), or when Clero has more than
5,000 records of places: then something that is open can be missing in the list.

**`clero`** of a copy is `null` when Clero has no record for exactly this place. With one, `changed` says that its files, or
their right to run, are not what Clero put there: then it is the person's copy, "Edited by you". Two copies of Clero can
have different versions.

**`chosen_apps`** and **`unfinished`** are on a personal row Clero has a record of. Apps that were only wanted, by an operation
that did not come to its end, are not in `chosen_apps`. `unfinished`: something was begun and did not come to its end; `apps`
still wait for it: all of them, also those in whose folder nothing was begun yet when the program ended. It can be empty when only something was to be taken away. `kept` is there when a copy was taken away for it and nothing
came: its ids for `put_back`. **Then `copies` can be empty: such a row has to be shown all the same**, or the person never learns that a
skill is missing. See "After an interruption".

`places` has each folder in which something is open, and all that is needed to ask for it again, also after the page was loaded anew:
`action`, `apps`, and in `source` what was to come: `skill`, a version of the catalog; for `fill_in` `from`, the place that was copied; for `put_back`
`kept`. `kept` of a place is what left it and nobody brought back, the oldest first, **also through several interruptions**. `operations` are the
operations that are open; `keep_as_is` needs them.

**`record_unreadable: true`** on a row: what Clero wrote down about one of its places cannot be read, perhaps only now.
Every change of this skill is refused with the same code until it can be. The files are not touched.

**`ambiguous: true`** on a row: one folder has two entries whose names differ only in capitals or accents. Nothing of them
can be changed until the person renames one.

**`kept_count`**: how many copies are in the kept ones now. `harness_skills.kept` has them. **`kept_slots`**: how many of the 5,000 places for them are taken,
also by what no list shows. When all are, nothing can be put aside: `kept_full`; `clear_kept` makes room, also with `leftovers` alone.

**`blocked`** is always `null`: nothing that was interrupted holds up anything any more.

**`lock`**: from the "skills" command line tool. It is on the copy in `~/.agents/skills` and on copies with the same files.

**`active`** of a plugin: `true`, or `null` when the app keeps no list that says so. Plugins that are switched off are
left out. Cursor never says it, Codex not for all; there the version written last is shown.

### The fingerprint

SHA-256 over one line for each file, sorted by the bytes of the path: path, `NUL`, SHA-256 of the file in lower case
hex, line feed. Paths are relative, with `/`, in UTF-8 and Unicode form NFC. Rights are left out. So are files named
`.DS_Store`, `Thumbs.db`, `desktop.ini` and folders named `.git`, `__pycache__`, in any case. For packages the server
must do the same. An example to test with, `SKILL.md` with the text `a` and `docs/é.md` with the text `b`:

    9ff6ed210e2b243368d769aec15d1a0525d6cfe656f4b999e76d5b6f9f2630e6

The "skills" tool does not copy files named `metadata.json`. To recognize its copies of a package that has one, the
server compares also with the fingerprint of the package without them.

## harness_skills.kept

Every copy that left an app's folder, the newest first, 100 on a page. **Also Clero's own unchanged ones**: those have
`clero.changed: false`.

```json
{ "type": "control_request", "request_id": "lrt_control_5", "action": "harness_skills.kept", "arguments": { "owner_id": 7 } }
```

```json
{
  "type": "control_result", "request_id": "lrt_control_5", "status": "ok",
  "result": {
    "version": 1,
    "kept": [
      {
        "id": "a1b2c3d4e5f60718293a4b5c", "group": "0f9b2c1e-7d44-4f1b-9a52-3f1f5a0c7e21",
        "name": "weekly-report", "title": "weekly-report", "description": "Writes the weekly report, my way",
        "kept_at": "2026-12-29T08:00:00.000Z", "until": null,
        "fingerprint": "1c0f9a8b7e6d5c4b3a29181706f5e4d3c2b1a09f8e7d6c5b4a39281706f5e4d3",
        "tree": "7e2d033c29cb9ae7083cb9b99badd840d0402820a6fee5ea5cdc28d1ff4fe043", "files": 4, "bytes": 18230,
        "folder": "agents", "path": "~/.agents/skills/weekly-report", "apps": ["codex", "cursor", "antigravity"], "link": false,
        "clero": { "organization_id": 12, "skill_id": "481", "version_id": "77ab", "installed_at": "2026-12-01T09:00:00.000Z", "changed": true }
      }
    ],
    "next": "2026-12-29T08:00:00.000Z_a1b2c3d4e5f60718293a4b5c",
    "slots": { "used": 2, "limit": 5000, "unreadable": 0 },
    "leftovers": { "count": 1, "bytes": 18230 }
  }
}
```

`next` goes into `after` of the request for the next page; `null` on the last one. It works also when that copy is gone by
then. `group` is the operation that put the copy aside. `link`: it was a link, and only the link is kept. Long names are cut
at 100 characters: a copy is put back by its `id`. `files`, `bytes` and `tree` are what is there now. A page can have fewer than 100 copies
although `next` is there: reading them ends after 10 seconds.

**They stay until the person clears them**, however old they are and however many. `until` is always `null`. `kept_at` is there for a
choice like "older than 30 days", which the page makes and shows as a list before anything is sent. `tree` is what
`clear_kept` needs; `null`: the copy cannot be read whole, and Clero cannot clear it.

**`unfinished: true`** on a copy: an operation took it away and did not come to its end. Perhaps it is the only one the person has. Offer to put
it back. It cannot be cleared before that is decided: `kept_needed`.

**`slots`**: `used` is the number of copies, of `unreadable`, and of what is told in `leftovers`. **`unreadable`**: there is something that cannot be looked at now, or whose
note is none of Clero's, or half of one. It is in no list, and nothing touches it: only the person can take it away by hand.

**`leftovers`**: what interrupted operations had prepared and nobody needs: new copies that never came to their place, and notes of
copies that never left it, also an empty one from a full disk. Nothing in it is the person's. Left out when there is nothing. While an operation runs, what it prepares counts too.

## harness_skills.compare

`before` and `after` are each a place of the list or a package of the server; at least one is a place.

```json
{
  "type": "control_request", "request_id": "lrt_control_2", "action": "harness_skills.compare",
  "arguments": {
    "owner_id": 7,
    "before": { "place": "5b1f0c7e2a9d4c3388e1f0a7" },
    "after": { "package": { "files": [
      { "path": "SKILL.md", "size": 28, "sha256": "a432b5a22a53b0aaca95850100f8ea32eb5a8c09d7d7624f75f74c539b817628", "text": "# Report\n\nWrite it shortly.\n" },
      { "path": "scripts/build.py", "size": 6120, "sha256": "b5bb9d8014a0f9b1d61e21e796d78dccdf1352f23cd32812f4850b878ae4944c" }
    ] } }
  }
}
```

`text` is optional, so that a large package need not be sent: ask first without texts, then again with those of the
files that say `text_needed`. A text must have the `sha256` and, in UTF-8, the `size` that are given.

```json
{
  "type": "control_result", "request_id": "lrt_control_2", "status": "ok",
  "result": {
    "version": 1,
    "same": false,
    "before": { "fingerprint": "9f2c1d5e8b7a60314c2d9e8f7a6b5c4d3e2f1a0b9c8d7e6f5a4b3c2d1e0f9a8b" },
    "after": { "fingerprint": "1c0f9a8b7e6d5c4b3a29181706f5e4d3c2b1a09f8e7d6c5b4a39281706f5e4d3" },
    "files": [
      { "path": "scripts/build.py", "change": "changed", "script": true, "before_size": 6001, "after_size": 6120, "parts": [], "lines": "text_needed" },
      {
        "path": "SKILL.md", "change": "changed", "script": false, "before_size": 30, "after_size": 28, "lines": "all",
        "parts": [[
          { "type": "same", "text": "# Report", "before": 1, "after": 1 },
          { "type": "same", "text": "", "before": 2, "after": 2 },
          { "type": "removed", "text": "Write it at length.", "before": 3 },
          { "type": "added", "text": "Write it shortly.", "after": 3 }
        ]]
      }
    ]
  }
}
```

Compare the fingerprints with those the person saw: the files may have changed since the list.

`files` has only files that differ, scripts first. `parts` has the lines around each change, three equal ones before
and after. `lines` says how much of it is there:

| | |
| --- | --- |
| `all` | Every change |
| `part` | Cut: at most 2,000 lines and 200,000 characters in an answer, 1,000 characters in a line |
| `limit` | Nothing, because the files before it used up the answer |
| `line_ends` | Only line ends differ |
| `text_needed` | The text of the package's file was not sent |
| `not_text` | An image or another file without lines |
| `too_large` | Over 1 MB |

## harness_skills.apply

Changes skills. Each action is about one skill, only `remove` about up to 200.

| `action` | Does | Needs besides `owner_id`, `operation_id`, `action` |
| --- | --- | --- |
| `add` | Writes a package for the chosen apps | `name`, `skill`, `package`, `download`, `apps`, `seen`, `agreed` |
| `update` | Writes another version wherever Clero has the skill now | `name`, `skill`, `package`, `download`, `seen`, `agreed` |
| `set_apps` | Changes the apps. New folders are written first, the others taken away after. Also "Try again" | `name`, `apps`, `seen`, `agreed`; for "Try again" also `skill`, `package`, `download` |
| `fill_in` | Copies one copy, Clero's or not, to apps that lack it, or have another one | `name`, `from: { "place" }`, `apps`, `seen`, `agreed` |
| `adopt` | "Let Clero manage it". Equal files are not touched, only the record is written | `name`, `skill`, `package`, `seen`, `agreed`; `download` only to replace other files |
| `remove` | Takes copies away | `skills: [{ "name", "seen", "agreed" }]` |
| `put_back` | Returns kept copies | **Changed:** `kept: [{ "id", "tree" }]`, just as `harness_skills.kept` showed them, `seen`, `agreed`; `apps` if others are wanted |
| `keep_as_is` | **New.** Touches no file, and ends that the skill is `unfinished` | `name`, `seen`, `operations`: those of the list |
| `clear_kept` | **New.** Deletes kept copies for good | `kept: [{ "id", "tree" }]`, up to 200, from `harness_skills.kept`; `leftovers: true` for those |
| `set_aside` | Not needed any more: always `refused`, `not_on_computer` | |

```json
{
  "type": "control_request", "request_id": "lrt_control_3", "action": "harness_skills.apply",
  "arguments": {
    "owner_id": 7,
    "operation_id": "0f9b2c1e-7d44-4f1b-9a52-3f1f5a0c7e21",
    "action": "add",
    "name": "weekly-report",
    "skill": { "organization_id": 12, "skill_id": "481", "version_id": "9f0c" },
    "package": { "files": [
      { "path": "SKILL.md", "size": 28, "sha256": "a432b5a22a53b0aaca95850100f8ea32eb5a8c09d7d7624f75f74c539b817628", "may_run": false },
      { "path": "scripts/build.py", "size": 6120, "sha256": "b5bb9d8014a0f9b1d61e21e796d78dccdf1352f23cd32812f4850b878ae4944c", "may_run": true }
    ] },
    "download": { "token": "one-time-token" },
    "apps": ["claude-code", "codex", "cursor"],
    "seen": [{ "place": "5b1f0c7e2a9d4c3388e1f0a7", "fingerprint": null, "skill_md_hash": "3013fdeb8a11b10b1eb795ec3ae8bfca38f7c26d" }],
    "agreed": [{ "place": "5b1f0c7e2a9d4c3388e1f0a7", "tree": "7e2d033c29cb9ae7083cb9b99badd840d0402820a6fee5ea5cdc28d1ff4fe043" }]
  }
}
```

- `operation_id`: 8 to 64 of `A-Z a-z 0-9 -`, new for each press of a button.
- `seen`: every personal place of that name in the list the person looked at, also those in folders no app reads, with
  the `fingerprint` and `skill_md_hash` of its copy; `[]` when there was none. When a place or its content is another one
  now, nothing is done: `changed_meanwhile`. For `put_back` it is the row with the name of the kept copy.
- `skill`: written into the record and given back in the list. `skill_id` and `version_id` are 1 to 200 visible ASCII
  characters without spaces.
- `package.files`: in the order of the download. `SKILL.md` must be at its root. Files that a fingerprint leaves out are
  downloaded but not written.
- `agreed`: see "Asking". `[]` when missing.
- `operations`: the ones the list showed in `unfinished`, or `[]`. When others are open by now, nothing is done: `changed_meanwhile`. Every action about a
  skill takes it, and `keep_as_is` needs it: a decision about one interruption must not end another one.

Examples of the other actions. `skill`, `package` and `download` are as above, here `{}`; `seen` is left empty:

```json
{ "action": "update", "name": "weekly-report", "skill": {}, "package": {}, "download": {}, "seen": [], "agreed": [] }
{ "action": "set_apps", "name": "weekly-report", "apps": ["claude-code"], "seen": [] }
{ "action": "fill_in", "name": "charts", "from": { "place": "5b1f0c7e2a9d4c3388e1f0a7" }, "apps": ["claude-code"], "seen": [] }
{ "action": "adopt", "name": "charts", "skill": {}, "package": {}, "seen": [] }
{ "action": "remove", "skills": [{ "name": "charts", "seen": [], "agreed": [] }] }
{ "action": "put_back", "kept": [{ "id": "a1b2c3d4e5f60718293a4b5c", "tree": "7e2d033c29cb9ae7083cb9b99badd840d0402820a6fee5ea5cdc28d1ff4fe043" }], "seen": [] }
{ "action": "keep_as_is", "name": "weekly-report", "operations": ["0f9b2c1e-7d44-4f1b-9a52-3f1f5a0c7e21"], "seen": [] }
{ "action": "clear_kept", "kept": [{ "id": "a1b2c3d4e5f60718293a4b5c", "tree": "7e2d033c29cb9ae7083cb9b99badd840d0402820a6fee5ea5cdc28d1ff4fe043" }], "leftovers": true }
```

### Asking

One rule for every action: **what would leave its place and is not exactly what Clero put there needs the person's yes,
to exactly this content.** The same for another skill of the catalog under this name, also when it is unchanged. It counts
for every folder that would leave or change, also in places the person did not name. So a page sends the request without `agreed`. When something has to be asked, nothing is done,
and the answer has all of it in `details.copies`:

```json
{
  "name": "weekly-report", "state": "refused", "code": "name_in_use", "folders": [], "kept": [], "left": [],
  "details": { "copies": [
    {
      "place": "5b1f0c7e2a9d4c3388e1f0a7", "name": "weekly-report", "folder": "agents", "apps": ["codex", "cursor", "antigravity"],
      "path": "~/.agents/skills/weekly-report", "link": false, "clero": false, "edited": false, "same": false,
      "fingerprint": null, "tree": "7e2d033c29cb9ae7083cb9b99badd840d0402820a6fee5ea5cdc28d1ff4fe043", "files": 12, "bytes": 7340032
    }
  ] }
}
```

After the yes it sends the same request with a **new** `operation_id` and `place` and `tree` of each copy in `agreed`. `tree`
is the fingerprint of the whole folder: every name, kind, content, link and right, empty folders too, and nothing left out.
When it is another one by then: `changed_meanwhile`, with the new copies to ask again.

- `clero`: Clero put it there. `edited`: and it is not exactly that any more, by one byte, one right or one file more, also a
  `.DS_Store`. So a copy can be `edited` although `changed` is `false` in the list, which reads less.
- `same`: it has the files that would be written. Then "Let Clero manage it" fits better than "Replace".
- `link`: a link. Of other names too, when they lead to a place that would be empty afterwards.
- `tree` is `null` when the folder cannot be read whole. Then nobody can agree to it.
- A copy here can be one the list does not have: a folder without a `SKILL.md`, a link to nowhere. A single file under the name of a
  skill is refused with `not_keepable`: the system cannot move it without the danger to replace another one.
- A copy that is exactly what Clero put there goes without a question.

Whatever leaves goes to the kept copies, whole.

### Rules

- Skills of plugins, of the apps and synced ones, and hidden folders, are never touched.
- Nothing is written below a link. A linked folder of skills that is really another folder of the same request needs
  nothing of its own.
- Written are real folders only: 0755, files 0644, or 0755 with `may_run`. In these folders:

| Chosen | Folder | Also read by |
| --- | --- | --- |
| `codex` | `agents` | Cursor, Antigravity: they get none of their own |
| `claude-code` | `claude` | Cursor, unless `CLAUDE_CONFIG_DIR` moved it |
| only `cursor` | `cursor` | |
| only `antigravity` | `antigravity` | |

- `add` for one more app keeps the apps that have this very skill already.
- `add`, `set_apps`, `fill_in` and `adopt` look in every folder the chosen apps read. A copy in a folder that is not
  written would hide the new one, so it has to go too. When an app that is not chosen reads it as well, and it is not this
  very skill of the catalog, nothing is done: `other_apps_use_it`.
- `update`, `adopt` and `put_back` also go where an unfinished operation wanted to write and nothing is now. What the person deleted by hand `update` leaves alone. A version whose
  only difference is that a file may run is another version.
- `set_apps` copies an unchanged copy of Clero; when there is none, the edited one, which is the person's there. It keeps the
  copies Clero has in the chosen folders as they are. With a package it brings all of them to that version.
- `fill_in` leaves alone what has the same files. It copies no links, no `.git` and no special rights.
- `adopt` takes every copy with the files of the package, also when only `metadata.json` is missing. When the folder is
  nothing but these files, with plain rights, it is not touched. Otherwise (a `.git`, a `.DS_Store`, other rights, a link)
  it is asked for with `same: true`, kept whole, and a clean copy comes. The chosen apps are then all that read the skill now.
- `remove` takes Clero's copies, and of the others those that are in `agreed`. The rest is in `left`.
- `put_back`: when an app has the skill now, or `apps` is given, exactly one copy that is no link, and it goes everywhere the
  skill is, or to these apps. Else each copy returns to its own place. So does, without `apps`, one that an interrupted operation took away,
  and a link. **The kept copy stays** among the kept ones. It goes back only while it is what `tree` says; the times of the files are new. A copy
  without a `SKILL.md` does not take the place of a skill that works: `not_copyable`.
- `clear_kept` deletes a copy only when it is, down to each byte, what `tree` says; else `changed_meanwhile`, and nothing of it is
  touched. Each file is compared once more right before it goes, in the very folder in which it was, and whose the computer is, is asked before each one. A copy that
  something open still misses is not cleared (`kept_needed`), and none while the record of its place cannot be read. The answer has one entry in `skills` for each copy, in the order of the
  request, and one more for `leftovers`, **also when it is refused or fails before anything was looked at**; `unfinished` with its id in `kept` when a part of it is left. That part is in the list, and can be cleared like all others.
- A copy is written down as Clero's only when it is exactly what Clero wrote: one that was edited is the person's wherever it
  is copied or put back to.

### The answer

```json
{
  "type": "control_result", "request_id": "lrt_control_3", "status": "ok",
  "result": {
    "version": 1,
    "operation_id": "0f9b2c1e-7d44-4f1b-9a52-3f1f5a0c7e21",
    "action": "add",
    "state": "partial",
    "finished_at": "2026-12-29T09:00:02.000Z",
    "skills": [
      {
        "id": "weekly-report",
        "name": "weekly-report",
        "state": "partial",
        "code": "no_rights",
        "folders": [
          { "folder": "agents", "apps": ["codex", "cursor", "antigravity"], "state": "written", "code": null },
          { "folder": "claude", "apps": ["claude-code", "cursor"], "state": "failed", "code": "no_rights" }
        ],
        "kept": ["a1b2c3d4e5f60718293a4b5c"],
        "left": []
      }
    ]
  }
}
```

| `state` | Final | |
| --- | --- | --- |
| `running` | no | It runs, maybe in another program of Clero. `skills` is empty |
| `unfinished` | see below | It was begun and did not come to its end. The folders say what is there now, and the person decides. Asking `status` again changes nothing |
| `done` | yes | All of it |
| `partial` | yes | A part. What is done stays done: the folders say which, and the row in the list has `unfinished`. "Try again": `set_apps` with `chosen_apps`, and with the package after an `add` or `update`; or the same action as before |
| `refused` | yes | Nothing was done: a rule, or a yes that is missing |
| `failed` | yes | It went wrong, and everything is as before |

**Places are changed one after the other, and each is whole by itself.** Nothing that is done is taken back when a later one
does not work out.

### After an interruption

`unfinished` is the answer when the program ended in the middle, and also when it goes on but a change went wrong after its first
move, or somebody else was faster. **Clero then takes nothing back and finishes nothing**, not at the next start either. Each folder that is
open has `state: "failed"` and **`now`**, what is in it:

| `now` | In the place is |
| --- | --- |
| `old` | Exactly what was there before |
| `new` | Exactly what was to come. Clero did not get to write down that it is there |
| `nothing` | Nothing. The old copy is whole among the kept ones, its id in `kept` |
| `other` | Something else |
| `unknown` | It cannot be looked at now |

What a page offers, each an ordinary request with a new `operation_id`:

| | |
| --- | --- |
| "Put my version back" | `put_back` with the ids of `kept`. It returns to its own place, whoever else has the skill |
| "Try again" | The same action as before. What is there already, exactly as wanted, is only written down |
| "Remove" | `remove`, also when nothing is there any more |
| "Leave it as it is" | `keep_as_is` with the `operations` of the list |

Any operation on this skill that ends well ends it too, but for a place that still misses its copy and of which it said nothing.
`finished_at` is `null`: it did not finish. The server must not wait for another state, and must not hold up other operations for it.

**The answer is worked out in one way**, right after the operation, at any time later, and when the same request comes again: from what was written down
of it, and from the disk as it is then. Only a step that stands there as done is told as done, and only while all of it is so: the same files,
whose they are, the version, the choice of apps, nothing in the place of what was removed, and each copy it counted on, which an app has to be able to
use, wherever a link leads. When it cannot be written down that something is done, it is not told as done, and stays open in the list. So a `done` can be
`unfinished` later, when the person changed something. `finished_at` stays the same. `details` are gone after a restart; load the list then.

`id`: what of the request a result is about: the name as it was asked for; for `clear_kept` the id of the copy, or `leftovers`. The results are in the order of the request.

`folders[].name` is there only for an entry of another name: a link that led to this skill and went with it. So a folder can be there twice.

`folders[].state`: `written`, `unchanged`, `removed`, `failed`, `not_done`. `apps` are all that read the folder, also those
that are not chosen or not installed. `kept` are ids for `put_back`: the copies of the person, and of an open folder also Clero's. `left` has the copies that stayed after `remove`, like
`details.copies`. In a `remove` of several each has its own state; one that fails holds up no other.

**Codes.** Stable. A page says and offers:

| `code` | What happened | What to say or offer |
| --- | --- | --- |
| `changed_meanwhile` | It is not as the person saw it, or agreed to | Load the list again; with `details.copies`: ask again |
| `name_in_use` | Another skill is in the way. `details.copies` | "Keep mine" or "Replace". When `same`: "Let Clero manage it". After a yes to `adopt` without `download`: send one |
| `edited` | The person changed Clero's copy. `details.copies` | The difference; "Keep mine" or "Replace" |
| `not_from_clero` | Clero did not install it. `details.copies` | For `remove`: "Remove it anyway" |
| `links_point_here` | Links lead to what would go. `details.copies` | Name the skills; "Remove them too". Without `details`: another skill of the request could not go; try again |
| `ambiguous_name` | One folder has two entries of nearly this name. `details.copies` | "Rename one of them" |
| `folder_is_link` | A folder on the way is a link, or Clero's own folder is one | "This folder is a link. Clero does not write there" |
| `other_apps_use_it` | What would have to go is used by an app that is not chosen. `details.apps` | Offer to choose those apps too |
| `too_large_to_keep` | Over 200 MB or 10,000 files and folders | "Too large to keep. Move it yourself" |
| `kept_full` | There are 5,000 kept copies, Clero's own counted too. There is no limit for all of them together in bytes any more | "Clear some kept copies first" |
| `folders_overlap` | A setting (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`) or a link leads an app's folder of skills into Clero's own folder, or around it. Nothing is opened, cleaned or written then | "The skills folder of an app is inside Clero's own folder. Change that first" |
| `not_keepable` | In it is something nobody could make again: a pipe, a device, special rights, something the person may not read, a name or the target of a link that is no text; or the folder itself may not be written; or it is a single file | "Clero cannot keep a copy of it. Move it yourself" |
| `not_on_computer` | There is no such skill, or no app reads it | Load the list again |
| `bad_name` | A name Clero does not write; a hidden link; kept copies of different skills | "Rename the folder", or delete the link by hand |
| `not_copyable` | The copy cannot be copied whole. `details.state`: that of the copy, or `bad_file_name` | Say which: too large, has links, not readable, a file name that not every system allows. For `put_back`: it has no `SKILL.md` and a skill that works is in its place, or it is a single file |
| `kept_gone` | The kept copy is not there any more | Load the kept copies again |
| `kept_needed` | **New.** An operation that is open took this copy away, and it can be the only one | "Decide about the skill first" |
| `place_gone` | No app uses the folder any more in which the kept copy was | Let the person choose apps |
| `download_failed` | No answer, a redirect, or longer than a minute | "Try again" |
| `download_refused` | 401, 403, 404 or 410 | "Try again", with a new token |
| `package_wrong` | The files are not those of the list | "Try again"; the server should look at it |
| `disk_full`, `no_rights` | As they say | "Make room" or "Clero may not write there" |
| `in_use` | A program holds it | "Close the app and try again" |
| `other_disk` | The folder of the app is on another disk than the home folder | "Clero can only write on the disk of your home folder" |
| `helper_missing` | **New.** The program that changes the disk is not there, or is another version. Nothing is written without it | "Install Clero anew" |
| `disk_not_supported` | **New.** The disk cannot move something without the danger to replace something else (some network and older disks) | "Clero cannot change skills on this disk" |
| `write_failed` | Another error of the disk, a change that did not come back within two minutes, or more than 5,000 entries in a folder that would be written | "Try again" |
| `record_unreadable` | With `refused`: what Clero wrote down about a place of this skill cannot be read, so nothing of it is changed. With `unfinished`: the same of this operation | "Clero cannot read its notes about this skill". Check the rights of `~/.clero/skills/places`. When a file there is broken for good, moving it away by hand makes the copy the person's |
| `busy` | Another operation took longer than 10 seconds, or one ended without anybody knowing yet whether its last change still comes | "Try again in a moment" |
| `stopped` | The program ended, the connection was lost, or the computer got another owner, before this was begun | "Try again" |
| `not_on_windows_yet` | Clero does not write skills on Windows yet | "Not on Windows yet" |

**Once only.** An operation that was begun is never done again, however late the same `operation_id` comes, also after a
restart and from another program of Clero. The answer is worked out anew each time, as above.
The token may be a new one; any other difference, or another owner, is `invalid_arguments`. Some answers are not remembered,
because nothing was looked at: after `busy`, `not_on_windows_yet`, `helper_missing`, `folders_overlap` and a
`folder_is_link` of Clero's own folder the same request can be sent again.

The server should wait at least 90 seconds for an answer: 10 for the lock, 60 for the download, and the writing.

## harness_skills.status

```json
{ "type": "control_request", "request_id": "lrt_control_4", "action": "harness_skills.status", "arguments": { "owner_id": 7, "operation_id": "0f9b2c1e-7d44-4f1b-9a52-3f1f5a0c7e21" } }
```

The answer is that of `apply`, with `running` while it runs, or `not_found`. It only reads.
`not_found` means that nothing was done: the request never arrived or was not remembered, or was another owner's.

## Whose computer it is

- `connected` says it with `owner_id`, the user id as a whole number. Without the field it is nobody's, and every request is
  refused: `wrong_owner`. A new connection begins with nobody.
- `heartbeat_ack` can change it: another number is the new owner at once, `null` or anything else is nobody. Without the
  field nothing changes.
- The end of the connection: nobody.
- **Right before the first change of each place** the owner must be the one who asked, on the same connection. Otherwise
  this place and those after it are not touched: `stopped`. A place that was begun is brought to its end while the program runs.
- A connection that was lost gets no answer any more, also when the same owner is back at once: ask `status`.
- When the owner changes on the connection, the old one gets `wrong_owner`, for all five actions. The new one gets
  `not_found` for the operations of the old one.
- An answer that cannot be sent is dropped. The owner asks `status` after the next connection.

## The download

The server builds this. The local agent asks for it only when a file has to be written, and never before a question.

    GET https://<the host of the WebSocket address>/api/v1/integrations/local-runtime/skill-package/
    Authorization: Bearer <download.token>
    Accept-Encoding: identity

- `200` with the contents of `package.files`, one after another in that order, and nothing before, between or after them.
  The length is the sum of the sizes. The local agent checks the length and the SHA-256 of every file.
- No `Content-Encoding`. Take care that no proxy packs the answer.
- No redirect. The files go through the server itself, not to an address of the storage.
- `401`, `403`, `404` or `410` when the token is not good (any more).
- The whole answer within 60 seconds.
- The token is 1 to 4,096 visible ASCII characters without spaces. The server gives no address; the local agent takes the
  one it is connected to. `ws://` is accepted only for `127.0.0.1`, `::1` and `localhost`.

## On the computer

All in `~/.clero/skills/`, which only the person can read. One folder for all organizations and programs of Clero. It must
be on the disk of the apps' folders.

| | |
| --- | --- |
| `places/<key>.json` | One small record for each place. The key is the beginning of a SHA-256 of its real path, with the name of the skill as a disk compares it: names that differ only in capitals or accents have one record. A copy is Clero's only under the very name that stands in it |
| `kept/<id>/` | `note.json` (what it is, where it was, and the key of the record that says whether it is missed; written before the move) and `files` (the folder, or the link). Without a note of Clero's it is not Clero's: it is in no list, and nothing in it is touched |
| `new/<id>/` | What is being prepared, one folder for each operation, with `made.json`, which says that Clero made it, a list of what is to be in each copy, and records on their way. Nothing that was in an app's folder ever comes here. An operation takes away what it made itself, thing by thing, and nothing of it once it is `unfinished`. The rest are `leftovers`: of them only goes what its list, or its name, proves to be Clero's, byte by byte. A record that somebody changed stays |
| `operations/<key>.json` | The owner, a SHA-256 of the request without the token, and for each place: its path, the digests before and after, the version and the apps that will stand there, and how it ended. Small, and not deleted |
| `lock.sqlite` | Empty. Who has SQLite's lock on it may write |

```json
{
  "version": 6, "path": "/home/maya/.agents/skills/weekly-report", "apps": ["claude-code", "codex"], "at": "2026-12-29T09:00:00.000Z",
  "installed": { "organization_id": 12, "skill_id": "481", "version_id": "9f0c", "installed_at": "2026-12-29T09:00:00.000Z", "tree": "7e2d033c29cb9ae7083cb9b99badd840d0402820a6fee5ea5cdc28d1ff4fe043", "shown": "a432b5a22a53b0aaca95850100f8ea32eb5a8c09d7d7624f75f74c539b817628" },
  "change": null
}
```

**The disk is the truth.** A copy is Clero's only when there is a record for exactly this place and the whole tree still equals
`tree`. Otherwise it is the person's. `shown` is the same of what the list reads. `change` is there from before the first move until all of it
was done, looked at once more, **and noted for the operation**: the operation, with what it can be asked for again, the apps that wait, the id of the kept copy, and
what earlier operations took away from here and nobody brought back. Its `state` is `waiting`, `begun` or `done`. **When several places are to be changed, each says `waiting` before the first one is**, so
no later word is needed for the list to know all that is missing. It counts from the moment in which the note of the operation says that all of them wait, unless that note also says that nothing was changed; else what was open before (`before`) still is. Until it is done `apps` and `installed` are the old ones. A record is only replaced while it is
still the one that was read, down to each byte. A record that is there and cannot be read is not the same as none.

**The program that changes the disk.** Node.js cannot move something without the danger to replace what came in the last instant, nor change something
relative to an open folder. So every change is made by a small program of its own, `clero-skills-disk` (Rust, `native/skills-disk`), which decides
nothing. Clero says for each change what it looked at: the folder and the thing in it, each by kind, device and inode. The program goes from the root of the
disk to that folder through no link, makes sure that it is the very one, keeps it open, and works in there:

- A move never replaces anything, also nothing that came just now (`renameatx_np` with `RENAME_EXCL`, `renameat2` with `RENAME_NOREPLACE`). When another thing than
  the one that was said came to be moved, it goes back at once, by the same kind of move. A disk that cannot do this is refused.
- A record is replaced by an exchange. The old one is compared before and after it, its content and rights too: when somebody wrote into it, also in the last instant, the two change back.
- A new file or folder is made only where nothing is.
- A file is deleted only when it is the very one, with the content that was said, in the folder that was said.

**What took place and what is sure are two things.** The program flushes after each move and exchange. When that fails it says so, and that the change is there. Clero then flushes the folders
again, up to three times; when that does not work the answer is `unfinished`, however well the new file can be read. Only a folder may be one that the disk cannot flush at all
(some network disks). There is no switch that turns flushing off: the tests that need speed use another build (`--features without-flushing`), which says so at the start, and which Clero refuses.

**A request has an end.** One that does not come back within two minutes, or within 1.5 seconds after the 5 seconds of grace of a stop, ends the program. What is on the disk is only looked at when
it is gone. When the system does not let it go, the operation is `unfinished`, and the lock is held until it is: nobody else writes before (`busy`).

There is no way around it: when it is missing or is another version, nothing is written (`helper_missing`). Its own tests (`cargo test`) put another program's
move exactly between its last look and the call to the system; the others let one run beside it as fast as it can.

**How a place is changed.** Nothing in a folder of an app is ever written into or deleted.

1. The new copy is prepared in `new/`, flushed, and read back. The note of the kept copy is written, then `change`.
2. Before something is taken away, each copy that is to stay has to be one an app can use: a `SKILL.md` that is a plain file and can be read, where a link
   leads too, with the files it had. When one is missing, nothing goes.
3. The way to the folder is still the same and no link, the computer is still theirs: then one move, of exactly the thing that was looked at.
4. What arrived is compared with what was agreed to.
5. The new copy moves in the same way.
6. The place is compared, the record is written, and the place is compared once more. When it is another one, also with the same files, it is
   the person's. Then the note of the operation says that it is done, then `change` goes, and only then somebody is told.

A comparison has three answers: the same, another one, and "cannot be looked at now". The last one decides nothing.

**When something goes wrong before the first move**, what was prepared goes, and everything is as it was: `failed`. **After it** everything stays as it is:
`unfinished`. There is no code that takes back or finishes something later.

**What is deleted**: kept copies and leftovers, by `clear_kept` and nothing else.

**No earlier format.** Until 30 Dec 2026 there were others (`installed/`, `journal/`, `kept/<id>/about.json`; and records with
`"version"` 1 to 5). They were only on one branch of the Clero desktop app that was never pushed: no release tag and no pushed branch has
any of it, nor have the installed apps that were looked at (Clero 0.66.0, Clero Local Agent 0.1.39). So there is nothing to take over. Should such a folder exist on a developer's computer: what
was kept lies in `~/.clero/skills/kept/<id>/files`, whole. Copy out what you want, then delete `~/.clero/skills`. Clero does not
delete copies with a note it does not know.

**Limits.** A package: 5 MB, 300 files. A kept copy: 200 MB, 10,000 files and folders. 5,000 kept copies. All of them together have no limit in
bytes: the page should show how much it is.

## What is guaranteed, and what is not

**Guaranteed**, and tested by stopping every action after every single step on the disk, by an error at each, and by random
sequences of everything together with a person who writes at any moment:

- An app finds a whole skill or none, never a part of one.
- What a person made is in its place or whole in the kept copies: every byte, link and right, until they clear it.
- After a stop nothing changes until somebody asks for it.
- Nothing leaves that the person did not agree to, unless it is exactly what Clero put there; and that is kept too.
- Nothing that somebody else puts into a place is replaced, not even an empty folder.
- Nothing outside of the kept copy the person chose is deleted, whatever is exchanged meanwhile.
- What is broken concerns its own place.

**Not guaranteed**

- *In the very last instant.* **Lost can be** only what is written into one file of a kept copy between the moment in which `clear_kept` has compared it and its
  deletion, the next call to the system. The same for a record of Clero's own that is taken away. What somebody writes into an old record after it was exchanged stays in `new/`, and is told as `unfinished`.
- *A folder that is moved away meanwhile.* When somebody moves a whole folder of skills just while Clero works in it, a new skill of Clero is in the folder where it is now.
- *A program that writes on in a file it has open* writes into the kept copy after the move. The text is there, and stays.
- *A power cut.* Files, folders and names are flushed before the move that needs them, and after it. A disk that says "written"
  too early, and some network disks, can lose the last moves. A folder that was flushed only at the second or third try counts as sure, which not every system keeps. Not tested with real power cuts.
- *Room.* Nothing goes by itself, so many updates take room until the person clears it.
- *Times, access lists, extended attributes and hard links* are not there any more in a copy that is put back.
- *A skill can be missing for a while.* When the program ends between the two moves of a place, the app has no skill there until the person
  decides. Before, the next start put the old one back.
- *A broken note* of a kept copy: its files stay in `~/.clero/skills/kept/` for ever, but no list shows them. The same for a copy nobody can read whole: it is in the list, and Clero cannot clear it.
- *The same files.* A copy with exactly the files and rights Clero wrote counts as Clero's, whoever put it there after an operation was over. It goes without a
  question, and is kept.
- *Other disks.* Folders on another disk than `~/.clero` are refused, also behind a mount.
- *Disks that change names* to another form of Unicode: a package with accents in its file names is refused there.

## Windows

Clero reads skills on Windows, but does not write them: `WRITES_ON_WINDOWS` in `apply.ts` is `false`, because nobody has
tried it on a real computer. `apply` answers `not_on_windows_yet`. A rename has other rules there, and
a program can hold a file open: `change.ts` has to be looked at for both first. Before it is switched on, a
person tries on Windows, with test homes only:

- the test script, with `CLERO_SKILLS_ALL_CRASHES=1`;
- names with spaces, in other alphabets, long paths, both forms of Unicode, reserved names;
- a folder that tells capitals apart;
- a file that another program holds open;
- junctions and links, with and without Developer Mode;
- Claude Code's folder on a second disk;
- two local agents, one of them killed at each step;
- the rights of `~/.clero/skills` for a second account.

## Errors

```json
{
  "type": "control_result", "request_id": "lrt_control_2", "status": "error", "error_code": "tool_failed",
  "message": "The skills could not be compared.", "details": { "reason": "not_comparable", "side": "before", "state": "too_large" }
}
```

| `error_code` | When |
| --- | --- |
| `unknown_message` | The local agent is too old |
| `invalid_arguments` | No `owner_id`. For `kept`: `after` is no `next`. For `apply` and `status`: a request that is not as described, or a known `operation_id` with another request. For `compare` `details.reason` is `invalid`: a side that is no place id and no safe package, or two packages |
| `wrong_owner` | The computer is not this person's, or the server did not say whose it is |
| `not_found` | For `compare`: the place is not there any more, so ask for the list again. For `status`: there is no such operation of this owner |
| `tool_failed` | `details.reason`: `not_comparable` with the `state` of the copy, or `timeout`. Without `details`: something else failed |

Whatever a change of skills could not do is not an error: its answer has `status: "ok"` and says so by state and code.

## In the code

`folders.ts` has the table of folders, also which one is written for which app. `names.ts` has the rules for safe names;
the server has the same ones. `plan.ts` works out what an action does, `plan-put-back.ts` and `plan-remove.ts` for their two, `plan-base.ts` what they share and what has to be asked. `change.ts` changes one place; it is the only file that
moves something in an app's folder. `places.ts` has the records, `kept.ts` the kept copies and the only deletion, `store.ts` what is prepared and the check that
no app's folder is in there, `notes.ts` what stands of each operation and what is open, `status.ts` the one way to an answer. All changes of the disk go through the few
calls of `disk.ts`, which `native.ts` hands to the program.

## Where it is plugged in

The Clero desktop app has the same code, in another repository (`local-agent/` there). Both programs use the same `~/.clero/skills` and take turns.
A change of a format there must reach both.

- **What the folder needs from outside:** the types of `@clero-local-agent/protocol`; `readLoginShellVariables` of
  `packages/coding-agents/src/harness-path.ts` (only `discover.ts` uses it); Node.js 22 with `node:sqlite`; and the program `clero-skills-disk`.
- **The program** is built from `native/skills-disk` by `scripts/build-skills-disk.mjs`, for macOS and Linux, never with a feature. The local agent looks for it
  in `CLERO_SKILLS_DISK_BIN`, else beside its main file. In the desktop app it is a second `externalBin`, signed like the daemon, and the launcher of
  `scripts/build-daemon-runtime.mjs` sets the variable. In the connector package it is `runtime/daemon/clero-skills-disk`. From the sources (`pnpm dev:cli`)
  run `pnpm build:skills-disk` and set the variable to the path it prints; without it skills can be read, and nothing is written (`helper_missing`).
- **In the packages:** `packages/daemon/src/websocket-client.ts` has `isAboutSkills` and what is logged of a message. `packages/daemon/src/daemon.ts` has
  `skillsConnection` and `setOwner` in the handling of `connected`, `heartbeat_ack` and `close`; the way past the queue in `enqueueMessage`; the branch in
  `handleMessage` that never queues an answer; `handleHarnessSkillsRequest`; and the signal and the bounded wait in `stop()`.
- **The tests** are in `pnpm test`, which builds the program first and needs Rust. Those that change many thousands of files are in `pnpm test:skills`,
  which `pnpm test` runs first and not beside the others: they hold up the system's news about files.
