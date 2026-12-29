# File transfers between machines

Status: living. Owner modules:
[`file-transfers/`](../../apps/backend/src/core/file-transfers/) (the engine),
[`nodes/node-transfers.ts`](../../apps/backend/src/core/nodes/node-transfers.ts)
(the engine on this node's links),
[`nodes/node-file-transfer.ts`](../../apps/backend/src/core/nodes/node-file-transfer.ts)
(what callers use) and
[`transfer-commands.ts`](../../packages/protocol/src/contract/domains/node-files/transfer-commands.ts)
(the commands between nodes).

Files and folders of any size move between two machines as a transfer in the
background. It takes the fastest safe route, goes on by itself after a lost
connection or a restart, and never leaves a damaged file. Every copy between
machines uses it: `transfer_files`, a project copy, file sync, seed files,
project-file updates and images in agent mail. Callers do not choose a method.

## Who does what

The **command node** creates the transfer, chooses the route, keeps the record
and shows the progress. That is control, and travels as ordinary commands over
its links. The **source** and the **destination** are the two ends; either may
be the command node itself. File data travels on a route of its own, in binary:
never in a command, a log, an event, a receipt or a model's context.

```mermaid
flowchart LR
  C[Command node]
  A[Source machine]
  B[Destination machine]
  C -. "control: list, pass, start, progress" .-> A
  C -. "control" .-> B
  A == "data, directly" ==> B
  A -- "data, only when neither can connect" --> C --> B
```

One of the three is **active**: it runs the pump (`pump.ts`) that asks for
blocks and hands them on. The destination pulls when it can reach the source,
the source pushes when only it can connect, and the command node does both
halves of a relay. The other machines only answer requests.

1. Both ends open the transfer. The source lists its files in pages of 500; the
   command node hands the pages to the destination, which checks every path and
   its free space. The route is looked for at the same time. Each list has an
   id: when the source has to build its list again, the destination drops the
   old one, since the same number may now mean another file. What it already put
   in place stays and is recognised by its hash.
2. The active machine moves the data. It no longer needs the command node.
3. The destination checks each file's SHA-256 and puts it in place in one step.
4. The command node closes both ends and writes the receipt.

## Routes

In this order (`routes.ts`):

1. **Direct, the destination connects to the source.**
2. **Direct, the source connects to the destination.** One side being able to
   connect is enough for both directions.
3. **Through the command node**, as a stream. It checks each block in memory and
   passes it on; nothing is written to its disk.

When the command node is itself an end, its existing link is the direct route.

- **Tried for real.** Every HTTPS address the command node knows for a machine
  is tried at once, with 2.5 s for all of them. An address counts only after the
  machine behind it proved its identity (see [Passes](#passes)). What was found
  is remembered for 10 minutes (2 minutes when nothing answered), or until a
  machine reconnects. An address known to work is used at once and proved again
  before the first file name is sent.
- **Encrypted only.** Between two leaves the address must be HTTPS with a valid
  certificate, Tailscale Serve included. A loopback address never counts, since
  it would lead each machine to itself. A leaf the command node reaches only
  through SSH is therefore relayed, inside that SSH connection. There is no
  setting to skip a certificate check, and no new port.
- **Changing over.** A direct route that stays broken for 5 s gives way to the
  relay, which goes on from the last verified block. Only bytes the destination
  accepted count as working: a route that answers small requests and loses every
  block is a broken one. Direct is tried again after a minute, then at growing
  intervals up to 10 minutes.
- **Silent connections.** When a route says nothing for 10 s, the machine is
  asked to prove itself again, and without an answer every request on the route
  is given up. A single request that stays silent while others are answered is
  given up after a minute plus the time its bytes need at the speed seen so far
  (`remote-ends.ts`). This happens after a network change, when old connections
  are dead and new ones work.
- **A new address of the link.** An SSH tunnel that comes back listens on
  another port. The command node then starts its own run again at that port.
- **What people see** is "Direct" or "Through *machine*", with the reason a
  direct route was not used, such as "Neither X nor Y has an HTTPS address the
  other could use."

### The data route

`POST /__orkestrator/transfer/v1/<transferId>/<operation>` on the gateway's
existing listeners (`data-route.ts`). It is answered before the gateway's login
check, because it has a stricter one of its own. Requests and answers are one
frame: a JSON header and raw bytes. The addresses hold the transfer's id, never
a file name or a pass.

| Request | Answer |
| --- | --- |
| Another address or method, a query, or an `Origin` header, which every web page sends | A plain 404 |
| An operation that does not exist, for any transfer id | 422, `unknown-operation` |
| An unknown transfer, or a missing, wrong or expired pass | 401, `pass-refused`, the same for all of them |
| `hello`, which needs no pass | 200 with the installation id, and a signature if the transfer is open here |

So `hello` does tell whether a transfer id is known. That is accepted: the id is
a random UUID, which only the machines of the transfer are given, and knowing it
opens nothing. The active machine needs the answer before it may send its pass.

## Passes

No leaf ever receives another node's gateway token. For each transfer
(`passes.ts`):

1. Each end makes an Ed25519 key pair for this transfer and role. The command
   node, which knows both machines already, gives each the other's public key.
2. The machine that serves data is asked, through the command node, for a pass
   for its peer's key.
3. The active machine connects and sends a random number. The serving machine
   signs it together with its installation id. Only when that signature is right
   does the active machine send the pass or any file name. A wrong identity or a
   certificate failure stops that route and is reported as the reason.
4. Every later request is signed with the key the pass was issued to.

A pass is good for one transfer, the files on its list, one direction and the
two named machines. It ends 10 minutes after its last use, when the transfer
ends or is cancelled, when either machine is detached, and with a restart. The
serving machine keeps only its SHA-256. A stolen pass is worth nothing without
the private key, which never leaves the other machine's memory. Pass, keys and
addresses are never logged, journaled or put in a receipt.

## Blocks

- A file travels in blocks of 2 MiB, each with its own SHA-256. The destination
  checks a block and writes it at its place in a temporary file
  (`.orkestrator-upload-…`) beside the final one. A damaged block is asked for
  again; more than five in one file count as a broken route.
- Files up to 256 KiB travel together, up to 200 files or 4 MiB a bundle.
- 4 blocks are under way at first and up to 16 while that makes the transfer
  faster (`lanes.ts`). The number falls when a machine says it is busy or its
  event loop answers more than 100 ms late.
- Blocks are compressed (zstd) only while a sample shows that packing takes less
  time than this link needs for the bytes saved.
- The whole file's SHA-256 is computed off the main thread, as the blocks
  arrive in order. Both ends must agree before the file appears.
- The state of the blocks travels as one bit each, in windows of 65,536 blocks
  (128 GiB of a file) that the pump asks for as it gets there. An answer is at
  most 8 KiB and a machine keeps only the windows in use, whatever the file's
  size (`block-state.ts`).
- **A temporary file another program wrote to** is not trusted any more. Its
  size and time are compared at every write and just before it is put in place.
  When they differ, the blocks on disk are checked against their hashes, and
  only those that differ are sent again. A write at the very moment the file is
  put in place cannot be told apart from one just after it.
- **A changed source** is noticed by its size, times and identity at each read.
  The file starts again, up to three times, then the transfer fails and says so.
  Blocks of two versions are never mixed.

## Recovery

Each machine keeps a journal: `node-transfers/journal.sqlite` in its data
folder, mode 0600. It holds the list, the hashes of verified blocks and, on the
command node, the transfer's record. It never holds content, a pass or an
address, and is not part of the backups. Written data reaches the disk before
the journal says so, in groups of 32 blocks or half a second. A power loss
therefore costs at most the blocks of the last group.

| What happens | What the transfer does |
| --- | --- |
| The connection drops | Asks again after 0.5 s, then after growing pauses up to 30 s. A machine that comes back ends the pause. Only unverified blocks travel again. |
| The source or the destination restarts | Its journal has the list and the verified blocks. It gets a new pass and goes on. |
| The command node restarts or is away | Running direct data goes on. The command node finds the run again from its record. A relay waits for it. |
| A crash while a file is put in place, or a lost answer to it | The journal says it was about to be; the next try looks which of the two files is there. |
| The temporary file is shorter than recorded | The blocks past its end are sent again. |
| The source forgot its list, or restarted while it built it | A new list with a new id replaces the old one at both ends. |
| A machine is off | The transfer waits, and says for which machine. |
| No progress for 24 hours | It fails with that reason. Hours with progress never end it. |

A failed or cancelled transfer can be continued from its verified blocks for a
week. After that its temporary files and journal rows are removed, by an hourly
sweep that also finds what a removed command node left behind. Temporary files
in a container that does not run stay in the journal, also when the transfer is
over for good, and the sweep tries them again every hour until they are gone.

The command node keeps the last 200 transfers. When there are more, copies
nobody sees in the list go first (file sync, seed files, mail), then those that
are complete, and last the failed and cancelled ones that can be continued.

A copy whose caller waits for the answer (file sync, seed files, mail)
gives up after a minute without progress instead of 24 hours. Progress is an
accepted block, a settled file, a further part of a file hashed, or bytes of a
block on their way over a slow link. That the run is still going is none.

## Files, folders and safety

- A path may name a folder. The list is built on the source in pages. `.git` is
  left out, links are not followed, and special files are skipped. The result
  counts what was left out and names the first 100 with the reason. A name with
  a line break or a backslash is left out as unreadable. The executable mark is
  kept.
- A folder is read a few entries at a time, and only the folders on the way down
  are open, so a folder with millions of files costs no more memory than a small
  one (`folder-walk.ts`). Bun's `opendir` has the whole folder in memory after
  the first entry, so on Linux the C library reads it (`folder-reader.ts`). On
  macOS the names of one folder are in memory.
- A path stays inside its project or environment. Each folder on the way is
  opened below the last one without following a link, and the same open folder
  is used to put the file in place (`directory-fds.ts`). Just before that, the
  path is looked up again from the project or environment itself: if either
  leads elsewhere by now, the transfer fails and writes nothing there.
- Nothing is written to `.git`. A file that exists is kept unless the caller
  asked to overwrite. File sync's expected SHA-256 is checked before the data
  and again when the file is replaced.
- What needed the user's approval still does: a coordinator changes a project's
  own checkout only through a request.

## Limits

All in `limits.ts` unless noted. There is no fixed limit on size.

| Limit | Value | Why |
| --- | --- | --- |
| Block | 2 MiB | 17 ms at 1 Gbit/s: little cost per request, little repeated after a break |
| Free-space reserve | 512 MiB | Room for the app's own database and logs, and for other programs |
| Free-space check while writing | every 64 MiB | |
| Trying a direct route | 2.5 s | Many round trips on any usable link |
| Broken direct route before the relay | 5 s | A Wi-Fi change passes; a lost route does not hold the transfer up |
| One silent request while others are answered | 60 s, and the time its bytes need (`remote-ends.ts`) | Three times the longest answer without data |
| No progress | 24 hours | A laptop closed overnight does not fail it |
| Unfinished files kept | 7 days | |
| Large transfers at once per machine | 3, and 12 of up to 64 MiB (`transfer-slots.ts`) | Small ones never wait for large ones |
| Requests served at once per machine | 32 over all transfers | Bounded memory; more are told "busy" |
| Transfers open per machine | 200 (`transfer-ends.ts`) | |

The destination adds up what all its transfers into one file system still need.
A folder of the project may be another disk's mount, so the room is looked up for
the folder each file goes to, and every disk has to have enough. One that would eat into the reserve is refused before any data, with the space
needed and available. One that reaches the reserve while it runs fails with that
reason and can be continued once there is room; what has arrived is kept.

**Speed limit.** There is none by default. Settings → General → "File transfer
speed limit" (`fileTransferLimitMbps`) sets one for that machine, shared by all
transfers it takes part in.

## Containers

The machine that hosts the container is the end. The container opens no
connection, and its network limits and firewall do not change
(`container-files.ts`, `container-channel.ts`).

- One small program (`container-helper.ts`) runs in the container for as long as
  the transfer needs it, started with `docker exec -i` as the container's normal
  user. It speaks over standard input and output and ends with its input. It
  needs only the image's Node. One helper moves 3 to 5 times as much as one
  Docker command per block.
- The helper is told paths, offsets and bytes. It never sees a pass, an address
  or the journal, so nothing in the container can read them.
- Paths are checked inside the container, folder by folder without following
  links, and again when the file is put in place. The host never opens a path
  the container controls.
- What the helper answers is not trusted. A list may hold only the files and
  folders that were asked for and what is below them; anything else ends the
  transfer. An answer the host cannot read ends that helper and nothing more.
- Free space is measured where the container stores the file. Temporary files
  stay in the workspace, and arrived files belong to the container's user.
- A container that stops or restarts makes the transfer wait. It goes on if the
  workspace still has the verified blocks and starts the file again if not. When
  another container took its place, the files that were already put in place are
  looked at too, and sent again where they are missing. A deleted environment
  ends the transfer with that reason.
- A transfer never starts a container: "Start the environment … to transfer its
  files."
- An image without what the helper needs is refused with "Update the Orkestrator
  base image and recreate the environment."

## For agents

- `transfer_files` takes files and folders. It answers with the receipt when the
  transfer ends within 5 seconds. Otherwise it answers with the transfer's id,
  and one message wakes the conversation when the transfer ends. When the
  conversation's mailbox cannot be found, the answer says that no message will
  come and that the agent has to look.
- `get_file_transfer`, `cancel_file_transfer` and `retry_file_transfer` read,
  stop and continue a transfer of the same conversation.

## For people

The command-node menu has **File transfers…**, and Settings → Machines a button
for the same list. It shows running and recent transfers with their files, size,
speed, time left and route, **Cancel**, and **Try again** after a failure, which
goes on from what has arrived. The list is loaded when it is opened
(`FileTransfersDialog.tsx`) and follows the `node-transfers-changed` event,
which carries only the number of active transfers.

## Older machines

A machine that can do all this says so with the hello capability
`node-transfers`. With one that does not, the command node uses the earlier
method: 4 MiB chunks through itself, up to 64 MiB a file, 256 MiB and 1,000
files a transfer, and no folders. Anything beyond that is refused with "Update
Orkestrator on *machine* …". See
[How files move between nodes](command-nodes.md#how-files-move-between-nodes).

## Measurements

```bash
bun scripts/benchmark-file-transfers.ts                     # all but the container
bun scripts/benchmark-file-transfers.ts slow --size 256
bun scripts/benchmark-file-transfers.ts container --image <Orkestrator image>
bun scripts/benchmark-file-transfers.ts small --source-root <older checkout>
```

The script starts a command node and two leaves with throwaway data on free
ports, puts a simulated link in front of each, and removes everything after. Its
header describes the options and the runs that cut the connection or kill each
machine part-way. Such a run ends with an error that names the transfer when the
transfer fails, arrives damaged, or takes longer than `--patience` (300 s) to
get under way or to end.

**Between real machines**, start `serve --address <host> --secrets <folder>` on
each leaf, with a copy of the same folder (it holds a throwaway certificate
authority). Copy the `<name>.json` files it writes to the machine that is to be
the command node and run the script there with `--secrets <folder> --leaf <name>
--leaf <name>`. The files hold the throwaway nodes' tokens: delete the folder
afterwards. No installed Orkestrator is touched.

One Linux host that was busy with other work, 2026-12-29. "Before" is the method
described under [Older machines](#older-machines), with 60 MiB, the most it
takes in a file:

| Leaf to leaf | Plain HTTP | Before | Direct | Relayed |
| --- | --- | --- | --- | --- |
| 1 Gbit/s, 1 ms, 512 MiB | 79 to 105 MiB/s | 27 to 31 MiB/s | 108 MiB/s | 83 to 91 MiB/s |
| 100 Mbit/s, 30 ms, 256 MiB | 11.9 MiB/s | 7.5 to 7.7 MiB/s | 11.7 MiB/s | 10.1 to 10.7 MiB/s |
| No limit, 4.2 GiB | 658 MiB/s | refused | 613 MiB/s | 429 MiB/s |
| 1,000 files of 4 KB, 1 Gbit/s, 1 ms | | 0.83 to 1.2 s | 0.55 to 0.66 s | 0.61 to 0.72 s |
| 1,000 files of 4 KB, 100 Mbit/s, 30 ms | | 2.0 to 2.3 s | 0.75 to 0.94 s | 0.79 to 0.84 s |
| 100 files of 4 KB, 1 Gbit/s, 1 ms | | 0.10 to 0.29 s | 0.10 to 0.42 s | 0.06 to 0.22 s |
| 100 files of 4 KB, 100 Mbit/s, 30 ms | | 0.21 to 0.33 s | 0.29 to 0.41 s | 0.29 to 0.32 s |

- **One small copy on a slow link** takes about 0.1 s longer than before: proving
  both machines and finding the route costs a few round trips.
- **Memory** stayed under 650 MiB per machine for 4.2 GiB, where an idle
  backend uses about 270 MiB. It follows the blocks under way, not the file.
- **The command node** carried nothing for a direct transfer. It answered other
  commands in 1 to 2 ms (middle), 12 ms (95th percentile) and at most 44 ms.
- **Into and out of a container**: 320 to 370 MiB/s in this run, 670 to 950
  MiB/s on a quieter host; one Docker command per block managed about 200.
- **Interruptions** (256 MiB at 1 Gbit/s): with every connection cut for 2 s,
  263 MiB travelled; with the source, the destination or the command node
  killed and started again, 256, 266 and 256 MiB. Each file arrived intact.

Two real machines, macOS and a real slow link have not been measured.

## Tests

`file-transfers/engine.test.ts` (blocks, damage, changed sources, space,
restarts), `block-state.test.ts` (files too large to write),
`folder-walk.test.ts` (listing), `data-route.test.ts` (passes, identity,
refusals), `machines.test.ts` (routes, relay, recovery between simulated
machines), `transfer-ends.test.ts` (clean-up), `container-files.test.ts` (the
helper without Docker) and `container-files.docker-live.test.ts`, which needs
Docker and an image named in `ORKESTRATOR_TEST_DOCKER_IMAGE`, and is skipped
otherwise. `tests/unit/file-transfer-benchmark.test.ts` covers the waits of the
benchmark, not its numbers.
