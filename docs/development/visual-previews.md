# Showing visual changes in the transcript

Status: Living — how an agent renders, saves and embeds the image that the root
`AGENTS.md` ("Show every visual change as an image in the transcript") requires.

Orkestrator renders Markdown images inline in the agent transcript
(`MediaBlock`, through the media resolver; see the Media and Image versions
entries in
[`docs/architecture/rich-transcripts.md`](../architecture/rich-transcripts.md)).
Use that, as follows:

1. **Render it.** Prefer a screenshot of the real UI: drive a throwaway dev
   profile with Playwright as described in
   [Isolated development and agent testing](agent-testing.md#manual-browser-qa).
   When the live stack cannot show the state (or you are proposing options
   before implementing), render a standalone HTML or SVG mock with the same
   styles and screenshot it with Playwright's headless Chromium. For an
   animation, capture its key frames.
2. **Save it in the worktree.** Write PNGs to `output/visual-previews/` in your
   working directory (git-ignored, so previews stay out of the change set). In
   a container that is `/workspace/output/visual-previews/`. Give each version
   a new descriptive name (`composer-before.png`, `composer-after-narrow.png`)
   rather than overwriting one file.
3. **Embed it with Markdown image syntax and an absolute path**, in the reply
   text itself:
   `![Composer after, 390px viewport](/abs/path/to/worktree/output/visual-previews/composer-after-narrow.png)`.
   Opening the file with a Read tool is not enough; the image must be in the
   message.

For Markdown images, the path must be absolute and inside
Orkestrator-managed workspace storage (your worktree) or the container's
`/workspace`. Files under `/tmp`, other directories outside the workspace, and
project-home checkouts show a placeholder instead of the image. Use PNG, JPEG,
GIF or SVG; keep images well under 8 MiB and 40 megapixels. A transcript
image keeps the bytes it first showed, so a later overwrite does not update an
earlier message.

What to show:

- Before and after when changing existing UI.
- A desktop and a narrow viewport when the change affects layout.
- Each reachable state the change touches (for example empty, loading, error).

Screenshots must not contain gateway tokens, credentials or other secrets. If
you genuinely cannot render the change, say so and why in the reply instead of
silently omitting the image.
