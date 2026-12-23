# Worker protocol (version 3)

OpenTinker talks to its PHP worker over newline-delimited JSON on stdin/stdout. Every
frame is one JSON object on one line, UTF-8. The worker starts every frame on a fresh line,
so bytes that bypass the protocol (a byte-order mark in an app file, `fwrite(STDOUT)`, a
child killed mid-write) end up on a line of their own instead of corrupting a frame.
Decoders skip empty lines, treat other non-JSON lines as stray output, and tolerate `\r\n`.

Every frame carries `nonce`, a random string chosen at boot and first seen on the `ready`
frame. Only the worker and its children know it, so a decoder can tell the worker's frames
from JSON that scratch code printed to stdout itself. The field is optional for decoders:
nothing else depends on it.

The TypeScript types in [`src/shared/protocol.ts`](../src/shared/protocol.ts) are the
reference. `PROTOCOL_VERSION` there must equal `Protocol::VERSION` in
[`worker/src/Protocol.php`](../worker/src/Protocol.php); a unit test checks this, and
the extension refuses a worker that reports a different version.

## Process model

```
extension ──stdin/stdout──▶ worker (boots the app once, stays pristine)
                              ├─ fork per run ──▶ fresh child: runs code, exits
                              └─ fork once ─────▶ kept-session child: runs code, stays
```

- The worker boots the project once (Laravel, plain Composer, or a custom bootstrap
  file) and never runs user code itself. If a child cannot be forked, the run fails with
  an error instead of running in the worker. Output printed while booting is captured and
  sent as an `output` frame.
- **Fresh runs** (`fresh: true`, the default) fork a child per run. The child starts
  from the booted app and is thrown away afterwards, so nothing leaks between runs:
  variables, imports, declared functions and classes, or container state.
- **Kept-session runs** (`fresh: false`) go to one long-lived child, so variables
  carry over. `reset` kills that child; Laravel does not boot again.
- While a child runs, the worker watches its input. `cancel` with the running run's id
  kills the child and the worker stays warm; a late `cancel` for an earlier run is ignored.
  Other requests wait in a queue; `ping` is answered immediately. The worker and the child
  write to the same pipe, so each takes a file lock (`frames.lock` in the private directory)
  around every frame: a pong can never land inside a large frame the child is writing.
- Each child leads its own process group. `cancel`, `reset` and shutdown kill the group, so
  processes the run started (a shell command, a queue worker) end with it. Without
  `posix_setpgid` only the child itself is killed. Processes a run leaves behind when it
  ends normally are left alone.
- Each child has a small watchdog process, forked by the worker, that waits on a socket to
  the worker. If the worker dies without cleaning up (`SIGKILL`, a crash), the socket
  closes and the watchdog kills the child's group, so no run outlives its worker.
- Run code must not read the protocol. On start the worker replaces itself, through
  `/bin/sh`, with the same PHP command plus `--input-fd=3`: requests then arrive on
  descriptor 3 and standard input is `/dev/null`, so `fgets(STDIN)` in a run gets end of
  input instead of the next request. Children also close their copy of the request stream.
  This needs `pcntl_exec` and `/bin/sh`, and is skipped when PHP's own command-line options
  cannot be told for certain (no `/proc`, and `ps` shows options before the script); the
  worker then runs as before, sharing standard input with its children. Without `pcntl`
  (runs happen in the worker) standard input stays the protocol stream.
- `modelHints` also runs in a throwaway child, so a model file with a fatal error cannot
  take the worker down.
- On end of input, `shutdown`, `SIGTERM`, `SIGHUP` or `SIGINT` the worker kills its
  children before exiting.
- If a child dies without finishing (a fatal error, `exit()` in app code, a kill), the
  worker reports it from the child's error log. The first logged fatal is used, because
  later ones come from shutdown handlers.
- PHP cannot load a class twice, so files read while booting stay as they were. The worker
  remembers them (project files, `vendor/composer`, the environment file, and which files
  exist in `config`, `bootstrap/cache`, `app/Listeners` and `app/Console/Commands`; other
  packages are left out). Before each fresh run the extension asks for `changes` and starts
  a new worker if there are any. A file whose timestamp changed but whose contents did not
  does not count. A kept session is never restarted on its own, because that would clear
  its variables: the run starts with a `stale` frame that names the changed files.
- Without `pcntl` (native Windows PHP) runs happen in the worker process. The extension
  restarts the worker before each fresh run instead.
- Database and Redis connections are closed before forking so parent and child never
  share a socket. Forked children exit with `SIGKILL`, which skips shutdown handlers
  inherited from the app, and they swap Laravel's exception handler for one that
  reports without writing to the console. Each child reseeds `mt_rand()`.
- PsySH's config, data and runtime directory, and the children's error logs, live in a
  fresh private directory (mode 0700, random name) created at boot and removed on exit.
  Nothing is read from a predictable path in the shared temp dir. A killed worker cannot
  remove its directory, so each boot also removes `opentinker-<16 hex>` directories in the
  same parent that belong to this user, are real directories (symlinks are never
  followed), were last changed more than a day ago and are not held by a live worker (a
  worker keeps a lock on `alive.lock` in its directory).

The extension uploads the worker to `/tmp/opentinker-<uid>/` inside containers (a
directory that must be owned by that user and not be a symlink) and to `~/.opentinker/`
over SSH, both through a private temporary file.

## Requests (extension → worker)

| Request      | Fields                                                         | Notes                                              |
| ------------ | -------------------------------------------------------------- | -------------------------------------------------- |
| `exec`       | `id`, `code`, `mode`, `fresh`, `rollback`, `fake?`, `imports?` | Runs code; see below                               |
| `cancel`     | `id`                                                           | Stops the running run with that id; others ignored |
| `reset`      | `id`                                                           | Clears the kept session (`ok: false` without fork) |
| `scope`      | `id`                                                           | Variables in the kept session                      |
| `imports`    | `id`, `source`, `line`                                         | Top-level `use` statements visible at `line`       |
| `changes`    | `id`, `before?`                                                | Which files loaded at boot have changed since      |
| `modelHints` | `id`                                                           | IDE stub describing each model's columns           |
| `log`        | `id`                                                           | Last 200 lines of the newest `storage/logs` file   |
| `ping`       | `id`                                                           | Liveness; the reply repeats the handshake          |
| `shutdown`   | —                                                              | Graceful exit                                      |

`mode` is `statements` (split into top-level statements, one card each) or `file` (one
card). `rollback: true` keeps every database connection the run uses in a transaction
and rolls them all back, including nested transactions (see below). `fake: true` keeps
mail, notifications, jobs and Laravel HTTP client calls inside the process (see below).

## Frames (worker → extension)

| Frame         | Fields                                                                                                                                                             | Notes                                                 |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------- |
| `ready`       | `protocol`, `php`, `framework`, `laravel`, `psysh`, `env`, `basePath`, `pid`, `capabilities`, `nonce`                                                              | Handshake after boot                                  |
| `output`      | `id`, `text`, `stmt`, `line`                                                                                                                                       | `echo`, PHP warnings, PsySH text, notices             |
| `dump`        | `id`, `html`, `short`, `stmt`, `line`, views                                                                                                                       | Each `dump()` argument                                |
| `value`       | `id`, `html`, `short`, `stmt`, `line`, views                                                                                                                       | A statement's returned value                          |
| `inline`      | `id`, `stmt`, `line`, `text`, `html`                                                                                                                               | Value requested by a trailing `//?`                   |
| `error`       | `id`, `stmt`, `line`, `errorClass`, `message`, `scratchLine`, `file`, `errorLine`, `frames[]`, `ms`                                                                | A statement failed; the run stops                     |
| `statement`   | `id`, `stmt`, `line`, `endLine`, `ok`, `ms`, `memory`, `short?`, `exit?`, `import?`, `queries[]`, `sql`, `sideEffects[]?`, `changes[]?`, `uncountedWrites?`        | Finalises one card                                    |
| `stale`       | `id`, `files[]`                                                                                                                                                    | Sent first in a kept-session run that uses older code |
| `scope`       | `id`, `vars[]`, `truncated?`                                                                                                                                       | Sent before `result` with the run's variables         |
| `result`      | `id`, `ok`, `failed`, `statements`, `ms`, `memory`, `rolledBack?`, `faked?`, `notices[]?`, `changes[]?`, `uncountedWrites?`, `ended?`, `stopped?`, `sessionReset?` | Last frame of a run                                   |
| `pong`        | `id` + the handshake fields                                                                                                                                        | Reply to `ping`                                       |
| `reset`       | `id`, `ok`                                                                                                                                                         | Reply to `reset`                                      |
| `imports`     | `id`, `statements[]`                                                                                                                                               | Reply to `imports`                                    |
| `changes`     | `id`, `files[]`, `hashes?`                                                                                                                                         | Reply to `changes`                                    |
| `modelHints`  | `id`, `php`, `count`, `skipped[]`                                                                                                                                  | Reply to `modelHints`                                 |
| `log`         | `id`, `path`, `lines`                                                                                                                                              | Reply to `log`                                        |
| `unsupported` | `id`, `request`                                                                                                                                                    | Unknown request type                                  |
| `fatal`       | `message`                                                                                                                                                          | The worker could not boot                             |

`capabilities` is `{ fork, parser, database, fakes }`. `framework` is `laravel`,
`composer` or `custom`. `short` is a one-line summary used for inline editor results and
run comparison.

**Output** is capped per run at 5 MB of text and 10,000 `output` frames. Past either, the
worker sends one `[opentinker] Output truncated…` line and drops the rest of the run's
output. Empty writes (`echo ''`) send no frame. Messages from the worker itself start with
`[opentinker]` and are never capped.

`changes` replies with up to 20 paths. `hashes` holds the contents (as hashes) of files
written so recently that their timestamp cannot settle whether they changed before or after
they were loaded. The extension passes them to the next worker as `before`, so one edit
never causes two restarts.

`notices[]` on `result` repeats, as plain sentences without the `[opentinker]` prefix, the
rollback messages the run already sent as `output` frames (a connection that could not be
rolled back, after-commit callbacks that never ran, side effects that really went out).
It is there so the extension can present them with the run's verdict; showing both would
show them twice.

**Views** on `dump` and `value` frames are optional and bounded. `html` cuts strings
after 100,000 characters and falls back to a compact rendering above 1 MB. Generators,
`LazyCollection`s, cursors and other iterators are shown by type: nothing counts or
iterates them, since that would run their source and use them up.

- `table`: up to 500 rows, 30 columns and 500 KB of cells for lists of arrays,
  Arrayables or objects. Rows stop being converted once the budget is spent.
- `preview`: up to 200 KB of HTML from a Mailable, an HTML HTTP response, an Htmlable,
  or a string that starts with an HTML tag. Shown in a sandboxed iframe.
- `model`: an Eloquent model card with class, key, table, attributes (value, type,
  cast, hidden, dirty), loaded relations and unsaved changes. A hidden attribute (in
  `$hidden`, or left out of `$visible`) keeps its row with `hidden: true` and an empty
  `value`. (The `html` dump shows what `artisan tinker` shows, hidden attributes included.)
- `copy`: `json` and `php` (short array syntax) renderings, each up to 200 KB; larger
  values get none rather than a partial copy.

Views never call a model's `toArray()`: `table` and `copy` read raw attributes (and, for
`copy`, loaded relations) without the hidden ones, so no accessor, cast or `$appends` runs
and nothing is lazy-loaded. Collections are converted item by item, so the size budget
stops a large one early. Displaying a value can still run app code where that is the point
(a Mailable's view for `preview`, `toMail()` for a faked notification's preview, once per
send); queries made while the worker displays something are not counted in the
statement's `queries`/`sql`.

**Errors** carry `frames[]` of `{ file, line, call, kind }` where `kind` is `scratch`,
`app`, `vendor` or `internal`. PsySH, php-parser and OpenTinker frames are removed.
Frames in eval'd code map to `scratchLine`, the statement's line in the scratch file
(PsySH pretty-prints code before running it, so finer positions are not reliable).

**SQL**: `queries[]` lists up to 100 `{ sql, bindings, time }` per statement, with SQL cut
at 10,000 characters and up to 100 bindings of 1,000 characters each. `sql` is
`{ total, time, repeated[] }`, where `repeated` lists query shapes that ran three or
more times, a likely N+1.

## Execution semantics

- Statements are split with the app's own php-parser (a PsySH dependency), so every PHP
  construct splits correctly and a syntax error is reported with its line before
  anything runs. A final expression without a semicolon is accepted, as in PsySH.
  Files containing `namespace`, `declare`, inline HTML or `__halt_compiler` run as one
  card. A tokenizer fallback is used only if php-parser is missing.
- A `return` outside any function, closure or class ends the file, as in PHP, also from
  inside an `if` or a loop. The statement that contains it and everything after it run as
  one card, so nothing after an executed `return` runs.
- `use` statements run on their own and produce no card unless they fail.
- `dd()` in the scratch file dumps each argument and ends the run cleanly
  (`ended: 'dd'`). `exit`/`die` in the scratch file are rewritten the same way; a bare
  `exit` takes no argument. They throw an `Error`, so `catch (Exception)` in scratch code
  does not stop them, and one caught by `catch (Throwable)` still ends the run after that
  statement. `exit()` in app or vendor code ends a fresh run with `ended: 'exit'`.
- PHP warnings and notices raised by a run are sent as `output` frames. Deprecations are
  not shown, so vendor deprecations on new PHP versions do not flood the results.
- `rollback: true` begins a transaction on the default connection before anything runs;
  if it cannot begin, the run fails and nothing runs. Every other connection gets its
  transaction just before its first statement or its first own transaction (Laravel's
  `beforeExecuting` and `beforeStartingTransaction` hooks), so no database is connected to
  unless the run uses it. Connections made during the run, including a new default
  connection and a reconnect after `DB::purge()`, are picked up from
  `ConnectionEstablished` and by checking the connection list before every statement.
  Afterwards every connection is rolled back to where the run found it.
  `rolledBack` is `true` only if every connection that ran a statement was covered from
  its first statement and was rolled back. It is `false`, with an `output` notice naming
  the connection, when the run ended the rollback transaction itself (`DB::commit()` one
  level too far, also when it begins a new transaction afterwards; a disconnect), when the
  database committed implicitly (a schema change on MySQL), when the rollback failed, or
  when a connection was already in use before it could be covered (one created while the
  app's event dispatcher was replaced, for example by `Event::fake()`). After such a
  commit, or after the run rolled the rollback transaction back itself, the next statement
  on that connection gets a new transaction. Code that bypasses Laravel's connections (its
  own `PDO`, another library) is not covered and not noticed.
- A rollback run counts the rows it changes, per statement and for the whole run:
  `changes[]` lists `{ table, connection?, inserted?, updated?, deleted? }`, with
  `connection` only when more than one was used. While the run lasts, Laravel's
  connections create a `PDOStatement` subclass that reports row counts. Rows undone by the
  run itself (a savepoint it rolled back) are taken off again. `uncountedWrites` is the
  number of write statements whose rows could not be counted, such as `DB::unprepared()`
  and upserts; they are never estimated. Rows changed inside the database by triggers and
  cascading deletes are not seen. Runs without rollback are not counted.
- Rollback only undoes database changes. With `rollback: true` and without `fake`, the
  worker counts queued jobs (other than on a `database`, `sync` or `null` queue), sent
  mail, sent notifications and Laravel HTTP client requests and reports them in a notice.
  It also reports after-commit callbacks (jobs, listeners or mail dispatched with
  `afterCommit`) that were discarded with the rollback and so never ran.
- `fake: true` covers Laravel's mailers, notifications, bus and queue (jobs, queued mail,
  queued listeners, queued broadcasts, raw pushes) and Laravel's HTTP client. Anything
  else is not faked: Guzzle or curl used directly, other SDKs, broadcasts sent
  immediately, sockets. Mail is captured at the transport: every transport name the mail
  manager can create maps to a capture transport, `url` (MAIL_URL) and the legacy
  `mail.driver` are taken out of the mailer config, and mailers resolved earlier are
  changed in place. Before anything runs the worker resolves every configured mailer, the
  default one and an on-demand `Mail::build()` mailer and checks that each holds the
  capture transport; if not, or if any fake cannot be installed, the run fails with
  `faked: false` and nothing runs. Afterwards the config, transports and facades are put
  back, and services the container first built during the run that hold a fake are
  forgotten, so a kept session sends for real again.
- Variables that act when destroyed are released before the rollback and the fakes end:
  `$job = dispatch(...)` dispatches when nothing holds the `PendingDispatch` any more. A
  fresh run releases all of its variables (its process ends without running destructors);
  a kept session gives up only variables holding a `PendingDispatch` or
  `PendingBroadcast`, which are then gone from the session. What they do is reported on
  the run's last statement.
- Kept sessions tolerate re-declared imports: PsySH rejects a second `use` of an alias
  (0.12.22+ tracks aliases by type, the releases just before it in one flat list; both
  are handled), so the worker drops imports the session already has with the same
  target. Changing what an alias points to needs a fresh run or a reset.
- A selection or line from a regular PHP file can carry `imports` extracted from that
  file (top-level `use` statements only, excluding trait uses and closure captures).

## Worker source

The worker is written as separate classes in [`worker/src`](../worker/src) plus
[`worker/main.php`](../worker/main.php). `scripts/build-worker.mjs` concatenates them
into `dist/worker.php`, one braced `namespace OpenTinker { … }` block per file, which
the extension uploads to each runtime. Classes that extend host-app classes are
declared in `main.php` after the autoloader loads.
