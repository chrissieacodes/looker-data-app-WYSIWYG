---
name: GitHub Data App Export & Privacy Guard
description: Safely package and export a Looker Data App (`app.js`, generated README, and full-page + per-tab PNG screenshots) to GitHub only after auditing for secrets, internal URLs, and proprietary data.
enabled: true
---

# GitHub Data App Export & Privacy Guard

Use this skill whenever the user asks to save, share, back up, or push a Looker Data App (`app.js`) and its screenshots to a GitHub repository.

## Mandatory Safety & Privacy Rules (NEVER SKIP)

1. **NEVER push autonomously to GitHub.** Always call `prepare_github_export` first to run the automated privacy/secrets audit and capture PNG screenshots of the main view and every tab, then present the **Review & Export to GitHub** modal so the human inspects every PNG and explicitly confirms there is no proprietary data.
2. **Hard Blockers (Refuse Export Immediately):**
   - Never export files containing API keys, Looker `client_id`/`client_secret`, OAuth/Bearer tokens, GitHub PATs (`ghp_`/`github_pat_`), GCP service-account keys, or passwords.
   - Never include `./data-apps-config.json` or any backend credential file.
3. **Proprietary Data & Metadata Scrubbing:**
   - Check every LookML model/explore referenced in `app.js`. Known public/synthetic demo datasets (`adk_lake_analytics`, `thelook*`, `cymbal*`, `world_taekwondo`, `suny_*`) are generally safe to preview; ANY unknown, internal, or customer LookML model MUST be flagged clearly so the human checks that **no proprietary numbers, customer names, revenue figures, or PII appear in the captured PNG screenshots**.
   - Offer and default to **Sanitized Export**, which strips internal `@looker-instance` hostnames, `@looker-dashboard-id`, and `@published-by` personal names/emails from the exported copy of `app.js` without modifying the user's local working file.
4. **Complete Visual Documentation (Overview + Every Tab):**
   - Capture crisp, clean (View Mode, no edit overlays) PNG screenshots of the main view **and** every interactive tab (`.da-tab-btn` / tab bar) so GitHub visitors see the entire Data App without running Looker.
   - Generate a clean `README.md` beside `app.js` embedding the overview and per-tab PNGs, LookML model/explore requirements, and setup notes.
5. **Atomic Commits or Pull Requests:**
   - Push `app.js`, `README.md`, and the human-approved `screenshots/*.png` together in a single clean commit (or on a feature branch with a Pull Request) via GitHub's HTTPS API — never requiring SSH keys inside Looker's browser sandbox.