# Business summary: OpenSEO (our copy)

This is the Digital Fusion Studios (DFS) copy of OpenSEO, kept at `iamcanadian1973/open-seo`. Each section names where its facts come from. Anything the sources do not settle says "Not decided yet".

## What it is

- An SEO tool: an open source alternative to Semrush and Ahrefs, made by EveryApp (source: `README.md`).
- Our copy is a fork of the upstream `every-app/open-seo` project. It keeps the upstream OpenSEO name (source: `AGENTS.md`).
- We self-host it on Cloudflare Workers, behind Cloudflare Access sign-in (sources: HQ project 54 summary; HQ log 72714; `docs/SELF_HOSTING_CLOUDFLARE.md`).
- What the fork adds: a safe update path for our self-hosted copy that keeps its settings and keys, and saves a release record (source: git history, PRs 5, 7 and 10).

## Who uses it

- Only DFS. It is an internal tool (source: HQ log 72687).
- Which DFS team members use it, and for which jobs: Not decided yet.

## Plans and prices

- Our copy has no plans or prices. It is not sold (source: HQ log 72687, internal tool only).
- For reference only: upstream sells a hosted version at openseo.so for $10/month (source: `README.md`). That is EveryApp's price, not ours.

## How money comes in

- None. Our copy earns nothing (source: HQ log 72687, internal tool only).
- Money goes out instead. We pay DataForSEO directly for the SEO data each request uses, and Cloudflare for hosting (sources: `README.md` "Costs" and "Self-Hosting"; `docs/DATAFORSEO_API_KEY.md`).
- Monthly budget or spending cap: Not decided yet.

## Main features (built today)

From `README.md` "Main SEO Workflows" and "OpenSEO MCP & Agent Skills":

- Keyword research
- Rank tracking
- Competitor insights
- Backlinks
- Site audits (no audit limit when self-hosted; source: `docs/SELF_HOSTING_CLOUDFLARE.md`)
- AI visibility
- An MCP server and agent skills, so AI agents such as Claude Code can use the SEO data
- Optional Google Search Console and Google Analytics connections (sources: `docs/SELF_HOSTING_GOOGLE_SEARCH_CONSOLE.md`, `docs/SELF_HOSTING_GOOGLE_ANALYTICS.md`)

Whether each feature is switched on and working on our live copy: Not decided yet. The live update was still waiting on Kyle on 20 Dec 2026 (source: HQ project 54 summary; HQ log 72791).

## Not built yet (planned or later)

- Run the pending update on our live copy, then save its release record. Kyle runs the deploy (source: HQ project 54 summary).
- Any DFS-only features beyond the upstream tool: Not decided yet.
- Upstream's own plans are in `docs/maintainers/specs/`. Which of them we will adopt: Not decided yet.
