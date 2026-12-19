---
name: polish-release
description: Polish an existing GitHub release's body into the project's bilingual (English + Chinese) template format with a References section built from merged PRs. Use when 修改 release、整理发布说明、release notes、编辑 release 内容、发版后整理、polish release、edit release body.
---

# Polish Release

Rewrite an existing GitHub release's body into the project's bilingual template, then push it back. The repo's release pipeline auto-generates a raw body on tag push (`generate_release_notes: true`) that does not match the bilingual template — this skill cleans it up.

## Structure contract

The required structure lives in exactly one place: `.github/release-notes-template.md` (read it). It is enforced by `scripts/validate-release-notes.js` (CI runs it on publish/edit). The rules:

- Section order must match the template.
- `Summary`, `摘要`, `References` must be present and non-empty.
- Each optional English section (`Features`/`Fixes`) and its Chinese pair must appear together — never one without the other.
- Optional sections with no content are omitted entirely — never an empty section, never `None`/`无` placeholders.
- `References` bullets use the exact format `<title> by @<login> in <pull url>`, followed by one `Full changelog:` line.
- `New Contributors` bullets use `@<login> made their first contribution in #<number>`.

## Workflow

1. **Resolve the target release.** Use the tag the user gave (e.g. `v1.0.14`), else the latest: `gh release list --limit 1`.

2. **Generate the deterministic parts.**
   ```
   node scripts/build-release-notes.js <tag>
   ```
   This resolves the previous tag (compare line in the existing body, else `git describe`), fetches merged PRs in the range, and prints a draft skeleton to stdout with `<<FILL: ...>>` markers where you must write content. It reuses the existing body's `## New Contributors` when present and falls back to detecting new contributors itself. It never writes files.

3. **Write the draft in the conversation** (not in the working tree). From the PR list in the skeleton:
   - `## Summary` — one English paragraph on why this release matters.
   - `## 摘要` — Chinese translation of the Summary.
   - `## Features`/`## 功能` — user-facing additions (omit if none).
   - `## Fixes`/`## 修复` — bug fixes, reliability, dependency bumps (omit if none).
   - Translate each bullet into Chinese: PR title in Chinese, then `by @<author>` and URL as-is.
   - Consider visual media using the guidance below before finalizing the draft.
   - Keep `## New Contributors` and `## References` as printed, replacing every `<<FILL: ...>>` marker. Drop any section whose content is empty.

4. **Validate locally before pushing.** Write the finished draft to a throwaway temp file (e.g. `/tmp/release-notes-<tag>.md`, never inside the repo), then:
   ```
   node scripts/validate-release-notes.js /tmp/release-notes-<tag>.md
   ```
   On failure: report which section is missing/empty/asymmetric/out-of-order/malformed, fix the draft, re-validate.

5. **Push directly (no confirmation round).**
   ```
   gh release edit <tag> --notes-file /tmp/release-notes-<tag>.md
   ```

6. **Clean up.** Delete the temp file.

## Visual enhancements

Keep release notes textual by default. Create release-specific visual media on demand when it helps users understand a meaningful user-facing change. Optimize for the reader's experience and product presentation quality, not the number of visuals.

- Prefer screenshots for new or redesigned UI and short recordings for interactive workflows. Routine fixes and dependency updates generally need no media.
- Do not reuse screenshots or recordings from merged PRs or existing documentation. Instead, run the target release in a suitable test environment, exercise the relevant functionality end to end with realistic, non-sensitive demo data, and capture the actual working UI or workflow. If the feature cannot be verified or captured at sufficient quality, omit the media without blocking the release.
- Treat the real screenshot as the source of truth. If image-generation or image-editing capabilities are available, prefer screenshot-grounded image generation/editing to produce a polished release-ready visual. Otherwise, refine the real screenshot using available editing tools. Use purposeful cropping, readable annotations or callouts, subtle emphasis, and clean composition to explain what changed, how it works, and why it matters. Preserve the actual UI, labels, values, and behavior; never invent features, fabricate screenshots, or obscure meaningful details. Compare the result with the original capture and fall back to a clean unaltered screenshot if fidelity cannot be ensured.
- Apply a high quality bar: clear and legible at release-page width, visually consistent with the product, free of debugging artifacts and distracting clutter, understandable without PR context, and safe for public viewing (no credentials, private data, or internal-only URLs). Add concise explanatory captions only when useful.
- Place media near the relevant content in an existing section (prefer `Features`, or `Summary` when appropriate). Share the same visual across the bilingual notes rather than duplicating it. Do not add section headings or alter the required bilingual sections, References, or New Contributors.
- Use descriptive Markdown image alt text. For a video hosted as a GitHub user attachment, use its URL on a standalone line; prefer MP4 with H.264 encoding. Do not assume a release asset or external video URL renders as an inline player.
- Check that media links are accessible to the intended audience and preview their rendering where possible before publishing. If inline video playback cannot be verified, use a verified link (optionally with a preview image) instead. Omit broken or inaccessible media; do not commit media files to the repository just for the release notes.
- When polishing an existing release again, retain only valid, release-specific media that meets these requirements and avoid duplicates. Media is optional and must never replace the required textual summaries or feature descriptions.

## Notes

- Editing a release is externally visible and re-triggers the `release: edited` GitHub event (which runs the validator in CI). Always validate locally first.
- The temp file is only for validation input — keep iteration in the conversation.
- If the existing body already partially follows the template (e.g. a prior run already edited it), reuse the good parts rather than regenerating from scratch.
