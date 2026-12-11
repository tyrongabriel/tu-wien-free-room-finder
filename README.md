# TU Wien Free Room Finder

Find TU Wien rooms with no blocking TISS schedule entry for a chosen time
interval — without a server. A small Go binary fetches room schedules from
TISS once a week, writes static JSON into this repo, and a static page
(GitHub Pages) loads that JSON and searches it entirely in the browser.

"Free" means no *blocking* TISS event overlaps your interval. It does not
guarantee a room is unlocked, bookable, or suitable for study — check the
room's TISS schedule (linked per result) before you go. Data can be up to a
week old; the page shows when it was generated and until when it is valid.

> [!IMPORTANT]
> **Unofficial project — not affiliated with, endorsed by, or sponsored by TU Wien.**
> Room data is derived from TU Wien's TISS room schedules (see [NOTICE](NOTICE)).
> “TU Wien”, “TISS”, and “roomTUlearn” belong to their respective owners and are used
> only to identify the source. The data is a snapshot that can be up to a week old —
> always confirm a room in TISS (per-room link) before relying on it. Source code is
> MIT-licensed ([LICENSE](LICENSE)); the generated `data/` JSON is **not** covered by
> the MIT license.
>
> This project is non-commercial (no ads, no tracking, no profit) and deliberately
> caches aggressively: the fetcher visits TISS only once a week (throttled to at most
> ~5 requests/second) and the site serves that static snapshot — visitors never query
> TISS directly. **If you work for TU Wien and are not happy with this, please open an
> issue: I’ll gladly comply and adjust or remove the feed/data promptly if anything
> about it is an issue.** The tool is simply meant to be useful for finding a free
> room between lectures.

## How it works

```
TISS ──weekly──▶ fetcher/ (Go) ──▶ data/index.json
                               data/buildings/<CODE>.json
static page (Tailwind + DaisyUI compiled to vendored CSS, Alpine.js vendored) ──loads JSON──▶ client-side search
```

- **Horizon:** each fetch covers the next 30 days (Europe/Vienna). Queries
  outside the fetched horizon are rejected in the UI instead of silently
  reporting every room as free.
- **Event classes** are classified by the fetcher (single source of truth):
  `b` blocking, `l` roomTUlearn (room released for self-study), `o` online.
  Holidays are stored once, globally, in `index.json`. Results show a
  `roomTUlearn` badge when a TUlearn span fully covers your interval, and
  `partly roomTUlearn` when it only overlaps.
- **Failure policy:** if the building/room lists cannot be fetched, the run
  aborts and the previous week's JSON stays live. Individual rooms whose
  schedule check fails are omitted (never shown as free) as long as they are
  ≤ 2 % of all rooms; the counts are published in `index.json` (`stats`).

## Development

The environment is defined by Devbox (`devbox.json` + committed
`devbox.lock`) and used identically locally and in CI:

```sh
devbox shell          # or just use `devbox run …` per command
devbox run test       # go test ./...
devbox run build      # CGO_ENABLED=0 go build -o room-finder ./fetcher
devbox run fetch      # ./room-finder -out data        (fetches live TISS data)
devbox run validate   # jq-check the generated JSON
devbox run checks     # prek run --all-files (pre-commit hooks)
devbox run css        # rebuild public/tailwind.css after changing classes in public/
```

Pre-commit checks are managed by [prek](.pre-commit-config.yaml) (pinned
via Devbox). Install the git hook once per clone — and commit from inside
the Devbox shell so `prek` is on PATH:

```sh
devbox run -- prek install
devbox shell && git commit ...
```

To try the fetcher on a subset first, pass `-only-buildings AA`:

```sh
devbox run build && ./room-finder -out data -only-buildings AA
devbox run serve   # assembles _site/ (public/ + data/) and serves http://localhost:8000/
```

Throttle defaults: request starts
are spaced ≥ 200 ms apart across 2 workers, with retry and 429 handling
(`-throttle`, `-workers` flags override).

## CI / deployment

- **`weekly-fetch`** (`.github/workflows/fetch.yml`): Mondays 05:00 UTC plus
  manual dispatch. Installs the pinned Devbox environment, runs tests,
  builds the fetcher from the checked-out commit, runs it, and commits
  changed `data/` back to `main`, then dispatches `pages.yml` (token pushes
  don't trigger push workflows). Building in the same job guarantees
  the fetch always uses the latest binary from `main`.
- **`ci`** (`ci.yml`): tests + build on pushes/PRs.
- **`release`** (`release.yml`): pushing a `v*` tag builds
  `room-finder` for Linux/macOS/Windows (amd64/arm64) and attaches the
  binaries plus `checksums.txt` to a GitHub Release — the same binary CI
  runs, for local use without a Go toolchain:

  ```sh
  ./room-finder -out data                 # from a repo checkout
  ./room-finder -version                  # prints build version
  ```

- **`pages`** (`pages.yml`): assembles the deployed site from `public/`
  (at the web root) plus `data/` (`_site/data/`) and deploys it as a
  GitHub Pages artifact. Enable once in repo settings: Settings → Pages →
  Source: *GitHub Actions*. (Private repositories need a paid GitHub plan
  for Pages; make the repo public or enable Pages accordingly.)

## Layout

| Path | What |
|---|---|
| `fetcher/` | Go fetcher: CLI entry (`main.go`), TISS client (`tiss/`), horizon fetching + atomic JSON publish (`fetch/`) |
| `public/` | Static site: `index.html`, Alpine app (`app.js`, vendored `alpine.min.js`), `styles.css`, compiled `tailwind.css` (generated by `devbox run css` — do not edit by hand) |
| `data/` | Generated room JSON: `index.json` + `buildings/<CODE>.json` (committed weekly by CI) |
| `devbox.json` / `devbox.lock` | Pinned dev/CI environment |
| `LICENSE` / `NOTICE` | MIT license (code) and rights/trademark notice (data, names) |

## License

- **Code** (`fetcher/`, `public/` excluding vendored Alpine): MIT — see [LICENSE](LICENSE).
- `public/alpine.min.js`: Alpine.js, MIT — see `public/ALPINE-LICENSE.txt`.
  Tailwind CSS and DaisyUI (npm packages, see `package.json`) are compiled into
  `public/tailwind.css` under their own MIT licenses.
- **`data/` is not covered by the MIT license** — it is generated from TU Wien TISS
  schedules; see [NOTICE](NOTICE) and the disclaimer at the top.

## Data schema

`data/index.json`:

```json
{
  "generatedAt": "2026-12-07T05:12:00Z",
  "horizonStart": "…", "horizonEnd": "…",
  "timeZone": "Europe/Vienna",
  "holidays": [[<epochSec>, <epochSec>], …],
  "buildings": [{"code": "AA", "name": "…", "file": "buildings/AA.json", "rooms": 42}],
  "stats": {"buildings": 20, "roomsTotal": 900, "roomsActive": 700,
            "roomsEmitted": 695, "roomsFailed": 5}
}
```

`data/buildings/AA.json` — one file per building (loaded lazily):

```json
{
  "building": {"code": "AA", "name": "AA - Hauptgebäude (Karlsplatz 13)"},
  "rooms": [{
    "code": "ACEG01 HS", "roomNumber": "ACEG01 HS", "name": "…",
    "capacity": 120, "mode": "…", "address": "…",
    "scheduleUrl": "https://tiss.tuwien.ac.at/events/roomSchedule.xhtml?roomCode=…",
    "mapsUrl": "https://maps.tuwien.ac.at/?q=…",
    "spans": [[<epochSec>, <epochSec>, "b"], …]
  }]
}
```

Span types: `b` blocking, `l` roomTUlearn, `o` online. All times epoch
seconds (UTC); the UI picks one day plus a from/to time range and
interprets it as Europe/Vienna wall time (day shown as dd.mm.yyyy with a
native picker behind it). Theme follows the OS by default (`System`,
resolved to DaisyUI winter/night), with explicit Light/Dark
overrides stored locally; on mobile the seat/roomTUlearn filters live
under a collapsed “Advanced filters” section.
