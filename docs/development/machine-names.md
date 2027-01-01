# Machine names stay out of the repository

This repository is public. A machine's name, the account on it and its private
address say who works where, and help nobody who reads a test or a record. They
must not reach code, tests, docs, screenshots, commit messages or pull request
text.

## What must not be committed

- **Machine names**: the host name of a maintainer's or contributor's computer
  or server, its short form, and a profile, branch, log or file name made from it.
- **Accounts**: the login on such a machine, and so a home folder such as
  `/home/<account>` or `/Users/<account>`. A public GitHub login is fine where
  it stands for the GitHub account, and not where it is a folder or local user.
- **Private network addresses**: Tailscale addresses (`100.64.0.0/10`,
  `fd7a:115c:a1e0::/48`), tailnet names (`<machine>.<tailnet>.ts.net`) and other
  private addresses of a real network.
- **Screenshots of any of these.** The check below does not read images. Look
  for a terminal prompt, a machine list, an "On ..." tooltip and a settings page
  that prints a path before you commit one.

Names of products stay: Mac mini, Omarchy (the Linux distribution),
`ork-worker`, and model names.

## What to write instead

**In a record** (a flaky test, a to-do, a benchmark or a report) say what
matters about the machine: its system, its architecture, its cores, whether
Docker was there. Keep every number, commit and finding. When two machines are
compared, keep them apart and say what differed. The existing records use these
labels, so a reader can follow one machine from record to record:

| Label | What it is |
| --- | --- |
| Linux host A | Linux x64, 16 cores, 62 GiB, Docker available |
| Linux host B | Linux x64, 16 cores, 62 GiB, a newer kernel than A, btrfs, no Docker for the agent account |
| Linux host C | Linux x64, 12 cores, about 30 GB, rootful Docker |
| Linux host D | Low-powered Linux laptop |
| Mac A | Mac, Apple M5 Pro, 18 cores, 64 GiB |
| Mac B | MacBook Pro, Apple M5 Max, 18 cores |
| Mac C | Apple silicon MacBook |

Give the hardware at the first mention in a file, as in `Linux host A (x64, 16
cores)`. For a machine that is not in the table, describe it, or add the next
letter here.

**In test data** use an invented name that still proves the same thing: the
same shape (a hyphen, a digit, one name that starts with another) and different
names for different machines. The tests use `birch`, `birch2`, `orchard-hq`,
`atelier-mill`, `rowan` and `lab3`.

| Kind | Examples the check accepts |
| --- | --- |
| Home folder | `/home/me`, `/Users/me`, `/home/user`, `/home/<account>` |
| Tailscale IPv4 address | `100.64.0.1` to `100.64.0.255` |
| Tailscale IPv6 address | `fd7a:115c:a1e0::1` |
| Tailnet name | `birch.example.ts.net`, `birch.tailnet.ts.net` |

## The check

`mise run guards -- --only private-names` runs it alone; `mise run guards`,
`mise run check`, `mise run test` and the CI lint job run it with the other
guards. It is `tests/source-guards/private-names.ts`, with its fixtures in
`tests/unit/private-names.test.ts`, and it reads everything a commit could
contain: the text and the path of every file, the target of every symbolic link,
and what is staged where the working copy has changed since. A line marked
`(staged)` is only in the staged version: run `git add` on the file again once
the working copy is clean.

- **With a private list** it reports each name in the list.
- **With or without one** it reports a home folder with an account name, a
  Tailscale address and a tailnet name, other than the examples above. A new
  example goes in the allowlists at the top of the guard.

Without a list, as on a CI runner or a new contributor's computer, the guard
passes on the names and prints one `NOTE private-names:` line that says they
were not checked.

A finding gives the file and the line, and for a listed name the line of the
list. It never prints the name, because CI logs are public: open the file at
that line to see it. In a path, `[private name]` stands for the match. A file
that cannot be read fails the guard with its error code alone.

It does not read images, other binary files, commit messages or pull request
text.

## Where the private list goes

Put it in `${XDG_CONFIG_HOME:-~/.config}/orkestrator-dev/private-names.txt`, or
anywhere else outside the repository with `ORKESTRATOR_PRIVATE_NAMES_FILE` set
to its path. A list inside the repository fails the guard. Every machine that
commits to this repository needs its own copy.

One name per line. Blank lines and lines that start with `#` are skipped.

```text
# machines
my-laptop
my-laptop.local
# the account on them
my-login
```

- Capitals do not matter, and only whole words match: `birch` is found in
  `birch-1`, `birchSeen` and `BIRCH`, and not in `birches` or `birch2`. List
  both `birch` and `birch2` when you have both.
- A name that is also an ordinary word would report every use of the word.
  List the phrases that mean the machine instead (`on the studio`), one per
  line. A phrase is found across a line break too.
- Do not list a public login that the repository needs, such as the owner in a
  GitHub URL. The home folder check finds it as a local account.
