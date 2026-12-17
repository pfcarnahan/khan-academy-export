# khan-academy-export

Back up a Khan Academy profile before the social features go away. Exports authored programs and their source code, comment/question/answer history, comments other people left on the programs, badges, statistics, and (with your own sign-in) self-only data like email, full badge inventory, account settings, notifications, login sessions and learning progress.

Unofficial. Uses Khan Academy's internal GraphQL API through a real browser tab. No npm dependencies.

## Requirements

- Node.js 22 or newer (uses the built-in `fetch` and `WebSocket`)
- A Chromium-based browser: Chromium, Google Chrome, Brave or Microsoft Edge. The tool looks in the usual places; pass `--browser <path>` or set `KA_EXPORT_BROWSER` if it can't find yours.
- macOS, Linux or Windows

## Usage

```bash
# Public data only (no sign-in): profile, programs + code, authored history, comments, statistics
node ka-export.mjs kaid_012345678901234567890123 --public-only

# Everything, including self-only data
node ka-export.mjs kaid_012345678901234567890123

# Sign in and export that account without typing its kaid
node ka-export.mjs
```

A dedicated browser window opens with a throw-away profile. Unless `--public-only` is set, the tool asks you to sign in inside that window and waits until you do. It never sees your password or reads cookies. When the run ends the window is closed and the temporary profile (with the session) is deleted.

Self-only data is exported only when the signed-in account is the target kaid. If you sign in as someone else, the run says so and exports public data only.

### Options

| Option | Effect |
|---|---|
| `--out <dir>` | Output root (default `./ka-export`) |
| `--public-only` | Skip sign-in; anonymous public data only |
| `--no-comments` | Skip comments other people left on the programs |
| `--no-progress` | Skip course / unit / per-item progress |
| `--region <code>` | Khan Academy region for the course list (default `US`) |
| `--limit <n>` | Process only the first N programs (quick test) |
| `--browser <path>` | Browser executable |
| `--port <n>` | Remote-debugging port for the export browser (default `9333`) |
| `--keep-profile` | Keep the temporary browser profile directory after exit |

## Output

```
ka-export/<kaid>/
  export.json                       everything consolidated
  README.md                         generated table of contents + counts
  getFullUserProfile.json           profile, stats, showcase, avatar, public badges (raw responses)
  avatar.svg
  programs/programs_list.json       all authored programs
  programs/json/<id>.json           full API response per program
  programs/code/<id>__<slug>.<ext>  source code (js / html / sql / py)
  programs/comments/<id>.json       comments on that program
  feedback/<TYPE>.json              authored discussion history by type
  feedback_all.json
  discussion_history.md
  programs_index.tsv
  comments_counts.tsv
  auth/                             signed-in only (when applicable)
    auth_user_profile.json, auth_combined_badges.json, auth_account_settings.json,
    auth_email_settings.json, auth_notifications.json, auth_login_sessions.json,
    auth_learn_menu_progress.json, auth_course_progresses.json
    topic_mastery/<unitId>.json     per-item completion status / best score for every unit
```

A zip `<username>_<kaid>_<date>.zip` is created next to the folder when the `zip` command is available. Runs are resumable: existing program, comment and topic-mastery files are skipped.

### What is in the comment files

`programs/comments/<id>.json` contains:

- `COMMENT` — Tips & Thanks left on the program
- `QUESTION` — questions on the program
- `PROJECT_HELP_QUESTION` — project help requests
- `answers` — answers to each question, keyed by the question's `expandKey`
- `replies` — all replies to comments/questions/answers, keyed by `expandKey`

## Not downloadable

- Raw activity logs (per-attempt problem logs with timestamps, hints, time taken; per-video seconds watched). The API returns `rawLogs: null` for regular accounts; the export carries each item's final completion status and best score instead.
- The list of votes cast (profile shows a count only).
- The list of flags raised (count only).
- Coach/classroom roster names.
- Notifications older than the latest 10.
- Deleted or hidden content.
- Program thumbnail and badge icon images (URLs only; the avatar SVG is saved).

## How it works

The site answers plain curl with a bot-challenge page, so requests are made with `fetch` inside a real tab on khanacademy.org that the tool drives over the Chrome DevTools Protocol. Queries are sent as `GET /api/internal/graphql/<name>?lang=en&hash=<djb2>&variables=<json>`; the query hashes come from the community-maintained [`bhavjitChauhan/khan-api`](https://github.com/bhavjitChauhan/khan-api) `safelist` branch (fetched at startup, cached at `~/.cache/ka-export/hashes.json`, with a bundled `hashes.json` as fallback). Thanks to its maintainers.

Khan Academy can change its API at any time. If a query returns `Operation not found in safelist` or `query did not validate against schema`, the safelist has moved on: refresh `hashes.json` or open an issue.

## Disclaimer

This tool was created by an AI agent under my direction. I have used it myself, but use at your own risk. (it should be fine though)

## Legal / etiquette

Use it on your own account, or on a profile whose public data you are allowed to archive. Khan Academy's Terms of Service prohibit scraping; this tool exists for people backing up their own work before the social features are retired. Data is from an internal API and is not an official Khan Academy export. This project is not affiliated with Khan Academy.

## License

MIT. See `LICENSE`.
