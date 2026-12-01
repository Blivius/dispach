# Writing documentation

Public documentation lives in `developer-docs/`. The Next.js and Fumadocs site in `site/` reads the Markdown in place and serves it at `/docs`.

The site deploys on Vercel from the repository root, because it also reads sources from `packages/` and results from `evals/`. The build commands live in the root `vercel.json`.

Internal design history and binding contracts stay in `docs/`.

## Choose the right home

- Add task-oriented setup and integration guidance to `developer-docs/runtime`.
- Add contribution workflow to `developer-docs/contributing`.
- Add silo lifecycle material to `developer-docs/control-plane`.
- Update a binding specification in `docs/` when code changes the contract.
- Link to an internal specification when readers need exact fields; do not copy the entire document into a guide.

Each section (`runtime`, `contributing`, `control-plane`, `reference`) has two files of its own:

- `README.md` is the section's index page.
- `SUMMARY.md` is its sidebar and its tab in the top bar. `- [Releasing](releasing.md)` is a page, a bare `- Title` is a group, two spaces of indent nest one level, and a `## Heading` line is a sidebar heading over what follows it. A group whose name is in `GROUP_ICONS` (`site/lib/tree.ts`) gets that icon.

Add every new page to that section's summary. A page's title is its first `#` heading; no frontmatter is needed.

Every top-level directory under `developer-docs/` is a section. `bun run docs:check` checks that:

- each section has a `README.md` and `SUMMARY.md`;
- every page appears in its summary;
- every local link and anchor resolves;
- the section lists in `site/lib/tree.ts` and `site/lib/source.ts` name exactly those directories.

The site reads the same `SUMMARY.md` files and fails its build if a summary names a page that did not load. A new section is a new directory plus an entry in both of those files.

Preview the site locally:

```bash
bun install
bun run --cwd site dev
```

## Richer pages, still plain Markdown

Every page stays plain Markdown so it reads on GitHub as well as on the site. The site renders a few GitHub-safe forms more richly:

| Write | GitHub shows | The site shows |
| --- | --- | --- |
| `> [!NOTE]`, `> [!TIP]`, `> [!IMPORTANT]`, `> [!WARNING]`, `> [!CAUTION]` on the first line of a quote | A GitHub alert | A callout |
| Headings numbered in sequence, `### 1. Install`, `### 2. Create an agent` | Numbered headings | Numbered steps |
| Consecutive code blocks with `tab="npm"`, `tab="Docker"` after the language | One block after another | One block with tabs |
| `[site:runtime-hub]: #` on a line of its own | Nothing: a link definition is never displayed | The hand-built block of that name (`SITE_BLOCKS` in `site/lib/remark-site.ts`) |

Don't link to a step heading. Its anchor is `#1-install` on GitHub and `#install` on the site, because the site drops the number, so no link works in both. Link to the section above the steps instead.

Every page also offers its Markdown: **Copy page** in the page header, `/llms.mdx/docs/<path>` for one page, and `/llms.txt` for the index.

## API reference

The server generates OpenAPI from the same router and Zod schemas used at runtime. The site renders the HTTP API pages from the committed snapshot. Refresh it after an API change:

```bash
bun run docs:generate
bun run docs:check
```

Do not edit `developer-docs/reference/openapi.json` by hand.

## Published branch

The docs site documents the branch it is deployed from, with no separate Stable and Next versions.
Pages may describe pre-release behavior, but must label it with the release line that provides it.
Describe planned behavior only when it is clearly marked as planned.
