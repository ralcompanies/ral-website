# Partner Portal

`/partners/` is a sign-in area where RAL shares project documents and Claude-made artifacts with outside partners. Each partner sees only the projects they've been added to.

## How it works

| Piece | Where | What it does |
| --- | --- | --- |
| Sign-in | Cloudflare Access (Zero Trust), protecting `www.ralcompanies.com/partners` | Emails the partner a 6-digit code and confirms they own that address. No passwords. |
| Permissions | `_partners.json` in the R2 bucket | Says which emails can see which projects. |
| Files | R2 bucket `ral-partners`, one folder per project | The documents and artifacts. |
| Gatekeeper | `functions/_middleware.js` | Checks the Access token's signature, reads `_partners.json`, and serves only the allowed projects. |
| Pages | `src/pages/partners/index.astro`, `project.astro` | The project list and project pages. They hold no partner data; they load it after sign-in. |

**This repo is public.** Never commit partner files, partner emails, or `_partners.json` here. They live only in R2.

On `*.pages.dev` previews, the Partner Portal answers "Sign in" and shows nothing, because Access only runs on www.ralcompanies.com.

## The admin page (`/partners/admin/`)

Admins manage the portal at www.ralcompanies.com/partners/admin/ without touching code or R2. Admins also see a "Manage people and files" link on the portal home.

- **People:** give someone access to one or more projects, tick or untick projects per person, remove someone from the portal entirely (which also signs them out), and edit the RAL staff who see every project and the list of admins.
- **Projects and files:** create, rename, and delete projects; add or remove people per project; upload files (into a folder heading, with an optional type label), replace a file, edit titles, descriptions, and dates, reorder, and remove; upload a Claude artifact as an interactive page (one HTML file, or a folder with `index.html`); and see files that are in R2 but not shown on the page.
- **Activity:** who changed what and when, plus "Undo": a copy of `_partners.json` is saved to `_backups/` before every change and any of the last 15 can be restored. Restoring doesn't bring back deleted files.

Every change saves right away. If two admins edit at the same moment, the second save is refused with a message to reload, so nobody overwrites the other.

**Who's an admin:** the emails in `managers` in `_partners.json` plus the `PARTNER_MANAGERS` Pages variable (comma-separated, full addresses only). Use the variable for the first admins; admins can add more on the page. An admin can't remove themselves, and people in `PARTNER_MANAGERS` can only be removed in Cloudflare. Being an admin and being in `admins` (sees every project) are separate.

Files up to 90 MB upload in one go. Bigger files upload in 50 MB parts automatically, so there's no practical size cap.

The code is `functions-lib/partners-admin.js` (API, under `/partners/api/admin/`) and `src/pages/partners/admin.astro` (page). Changes must come from the site's own pages: the API requires an `X-RAL-Admin` header and a same-site `Origin`.

### Trying changes on a preview link

Cloudflare Access only runs on www.ralcompanies.com, so on a `*.pages.dev` preview the portal can't sign anyone in. Test mode fills that gap. In Pages > Settings, under the **Preview** environment only:

1. Bindings: R2 bucket `PARTNER_FILES` → a separate test bucket (for example `ral-partners-test`, created in R2 first). Never the real `ral-partners`.
2. Variables: `PREVIEW_PARTNER_EMAIL` = the email to act as (for example your own), and `PARTNER_MANAGERS` = that same email.

Then open the PR's preview link, enter the preview password, and go to `/partners/admin/`. Everyone who knows the preview password acts as that email, which is why it must be a test bucket. Test mode only runs on `*.pages.dev` with the preview password set, and never on www.

### Keeping the sign-in list in step (optional, recommended)

Without this, the admin page controls what each person sees, but a brand-new outside partner also has to be added to the Access policy by hand before they can sign in. With it, every save rewrites the "Partners" Access policy's Include rules from the list (every partner email and domain, `admins`, and admins), and "Remove from portal" also ends their Access session and frees their seat.

Set these in Pages > Settings > Variables and secrets (Production), then redeploy:

| Name | Type | Value |
| --- | --- | --- |
| `PARTNER_MANAGERS` | Text | Admin emails, comma-separated |
| `CF_API_TOKEN` | Secret | An API token with Access: Apps and Policies Edit, and Access: Organizations, Identity Providers, and Groups Edit (the "claude-ral-website" token qualifies) |
| `CF_ACCOUNT_ID` | Text | The Cloudflare account ID |
| `ACCESS_POLICY_ID` | Text | The "Partners" policy's ID (Zero Trust > Access > Policies, or the application's policy) |
| `ACCESS_APP_ID` | Text | The "RAL partners" application's ID. Only needed if the policy is attached to the app rather than reusable. |
| `ACCESS_ALWAYS_ALLOW` | Text | Optional. Emails or @domains that must always be able to sign in even if they're on no list. |

Once this is on, the admin page owns the policy's Include list. Anything added to it by hand in the dashboard is replaced on the next save, unless it's also in `ACCESS_ALWAYS_ALLOW`.

## The access list (`_partners.json`)

```json
{
  "admins": ["you@ralcompanies.com"],
  "projects": [
    {
      "slug": "crozet-va",
      "name": "Crozet, VA",
      "location": "Albemarle County, Virginia",
      "summary": "One line shown on the project list.",
      "partners": ["jane@firm.com", "@lenderbank.com"],
      "items": [
        { "title": "Crozet New Town master plan", "path": "master-plan/", "kind": "Interactive plan",
          "updated": "2026-12-16", "description": "One line shown on the project page." },
        { "title": "ALTA survey", "path": "due-diligence/ALTA Survey.pdf", "kind": "Survey",
          "folder": "Due diligence", "updated": "2026-12-10" }
      ]
    }
  ]
}
```

- `admins` see every project.
- `managers` can use the admin page (full addresses only).
- `partners` takes full addresses or a whole domain (`@lenderbank.com`).
- `slug` is the folder name in R2 and the URL: `/partners/crozet-va/`. Lowercase letters, numbers, and dashes. `api`, `project`, and `admin` are reserved.
- `path` is relative to the project folder and matches the R2 key exactly, spaces included. A path ending in `/` is an interactive page (an artifact) and serves that folder's `index.html`. Any other path is a file.
- `folder` groups items under a heading on the project page. Leave it out for items that sit at the top. It's only a label, so it doesn't have to match the R2 folder, though keeping them the same makes things easier to find.
- Items show in the order listed, grouped by `folder` in the order each folder first appears.

## Downloads

Each file gets Download, plus Open for PDFs, images, and text files, which open in a new tab. Partners can tick files and use Download selected, use Download folder on any folder heading, or use Download all. One file downloads as is; more than one is zipped in the partner's browser, so the size of a zip isn't capped by the site. Download all keeps the folder structure inside the zip. The page shows each file's size, read from R2.

Interactive pages (paths ending in `/`) get Open only. They have no checkbox, they're left out of every zip, and the site refuses `?download` for them and for any file inside them. A partner can still save what their browser displays, so don't post a model you can't have leave the building.
- Changes take effect on the partner's next page load. No redeploy needed.

## Adding things

**A new partner on an existing project:** add their email to that project's `partners`. If they aren't yet allowed by the Access policy, add them there too (step 4 below).

**A new artifact:** upload its folder to `<slug>/<name>/` in R2 and add an entry to the project's `items`. Artifacts that load their own files with relative paths (`fetch('project.json')`) work as is.

**A shared file:** upload it to `<slug>/<folder>/<file name>` in R2 and add an entry with its `path`, `title`, and `folder`. The file name is what partners get when they download it.

**A new project:** pick a slug, upload files under `<slug>/`, and add a project entry.

Upload with the R2 dashboard or `scripts/partners_push.sh <local-folder>` (needs `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`).

Partner projects don't appear on the public site. The "Adding a project" checklist in README.md doesn't apply to them.

## Current setup (12/17/2026)

| Item | Value |
| --- | --- |
| R2 bucket | `ral-partners`, bound to the Pages project as `PARTNER_FILES` (Production) |
| Zero Trust | Team domain `ralcompanies.cloudflareaccess.com`, organization name "RAL Companies", Free plan |
| Login method | One-time PIN (emailed code) only. Instant sign-in is on, so partners go straight to the email box. |
| Login page | RAL branding: logo `https://www.ralcompanies.com/icon-512.png`, white background, ink text, header "Partner Portal", footer "Questions? partners@ralcompanies.com". A custom HTML login template isn't available on the Free plan (tried 12/17/2026), so the small Cloudflare Access mark stays. |
| Access application | "RAL partners", protecting `www.ralcompanies.com/partners`, session 1 week, HTTP Only cookie, hidden from the App Launcher |
| Access policy | "Partners" (Allow). Include: `jwein@ralcompanies.com` and emails ending in `ralcompanies.com`. Add outside partners here as well as in `_partners.json`. |
| `_partners.json` admins | `@ralcompanies.com`, so everyone at RAL sees every project |
| Seat expiry | Seats free up after 1 month without a sign-in (730h). That only frees the seat; the person can sign in again later. |
| Pages variables (Production) | `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD` (the app's AUD tag) |
| API token for Claude | "claude-ral-website" (no expiry). Permissions used: Access: Apps and Policies, Access: Organizations, Identity Providers, and Groups, and Workers R2 Storage, all Edit. Access: Custom Pages is no longer needed. |

**Claude artifacts that use live data** (a Google Sheets connector, shared storage, or "save" buttons) only work inside Claude. Copied here, they show the data built into the page when it was last published, read-only. Ask before posting one.

## One-time Cloudflare setup

1. **R2 bucket.** Cloudflare dashboard > R2 > Create bucket, named `ral-partners`. Keep public access off. Upload `_partners.json` at the top level and the project folders.
2. **Bind it to the site.** Workers & Pages > the site's Pages project > Settings > Bindings > Add > R2 bucket. Variable name `PARTNER_FILES`, bucket `ral-partners`. Add it for Production (and Preview if wanted).
3. **Turn on Zero Trust.** Dashboard > Zero Trust. Choose a team name (for example `ral`, giving `ral.cloudflareaccess.com`) and the Free plan (up to 50 users). One-time PIN login is on by default.
4. **Create the Access application.** Zero Trust > Access > Applications > Add an application > Self-hosted.
   - Name: RAL partners. Domain: `www.ralcompanies.com`, path `partners`.
   - Session duration: 1 week (or your choice).
   - Policy "Partners", action Allow, Include: Emails (and Emails ending in, for whole firms) for everyone who should be able to sign in. This keeps strangers from using up seats. `_partners.json` still decides which projects each person sees.
   - Login method: One-time PIN.
   - After saving, copy the application's **Application Audience (AUD) tag**.
5. **Tell the site about Access.** Pages project > Settings > Variables and secrets, Production:
   - `ACCESS_TEAM_DOMAIN` = `ral.cloudflareaccess.com` (your team domain)
   - `ACCESS_AUD` = the AUD tag from step 4
6. **Redeploy** (Deployments > latest production > Retry deployment) so the binding and variables take effect.

Until steps 2 and 5 are done, `/partners/` shows "The Partner Portal is not set up yet."

## Seats and cost

The Zero Trust Free plan covers up to 50 users. A user takes a seat when they first sign in. Seats free up automatically after 1 month without a sign-in (see Current setup), or you can remove someone by hand in the Zero Trust dashboard's user list. Past 50, the Pay-as-you-go plan is priced per user per month. Upgrading doesn't change anything in this setup.
