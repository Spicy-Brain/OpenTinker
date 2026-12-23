# OpenTinker

A scratchpad for Laravel and PHP inside VS Code. Write code in a scratch file, press
**Cmd/Ctrl+Enter**, and see what every line did: its value at the end of the line, and a
results panel with model cards, tables, dumps, SQL and errors. Code runs in your app's
real runtime: Docker, local PHP or SSH.

![Running code against a Laravel app, then trying an update and an email with rollback and fakes on](docs/images/demo.gif)

> OpenTinker is in preview. Please [report anything that doesn't work](https://github.com/Spicy-Brain/OpenTinker/issues).

## Features

- **Fresh runs by default.** Every run starts from a freshly booted app, so re-running
  a file never trips over leftover state. Laravel boots once and each run forks from it,
  so a run typically takes 10–40 ms. When code it loaded at boot has changed, it boots
  again first, so you never test an old version. Turn on **Keep variables** for a REPL.
- **Results per line.** Values at the end of each line, and a card per statement with
  timing, SQL and whether the result changed since the last run.
- **Eloquent model cards, tables, dumps and previews** of mailables, responses and HTML.
- **SQL insight** with bindings, timings and N+1 warnings.
- **Safe production runs.** Production targets turn red, and every run asks first,
  saying what the code looks like it will do and which calls it can't see into.
- **Try it first.** With **Rollback** on, database changes are undone after the run and
  the result says what they were, such as `orders: 1 updated, 8 deleted`. When it looks
  right, **Run and keep changes** does it for real.
- **Fake side effects.** What goes through Laravel's `Mail`, `Notification`, `Bus`,
  `Queue` and `Http` facades can be faked, and each result card shows what it would have
  sent, with a preview of each email.
- **AI agents, with limits.** Let Claude Code, Copilot or Cursor run code in your local
  app, with rollback and fakes always on.
- **Your real runtime.** Docker Compose (Sail included), `docker exec`, local PHP (Herd,
  Valet, Homebrew) or SSH, detected automatically on the first run.
- **Run code from anywhere:** a selection in any PHP file, a model ("Tinker this model"),
  a method, the clipboard, or a shared snippet with inputs.

## Requirements

- VS Code 1.90 or later. An Open VSX listing for Cursor, Windsurf and
  VSCodium is planned.
- A PHP project with its Composer dependencies installed, using **PHP 8.1 or later**
  where the app runs. Laravel 10–13 and plain Composer projects are tested.
- **PsySH** in the project. Laravel apps have it through `laravel/tinker`; otherwise run
  `composer require --dev psy/psysh`.
- For fast fresh runs, the `pcntl` and `posix` PHP extensions. Most Linux and macOS PHP
  builds have them. The official `php` Docker images need
  `docker-php-ext-install pcntl`. Without them, OpenTinker restarts PHP for each fresh
  run instead, which is slower.
- For Docker targets, the `docker` CLI with Compose v2. For SSH targets, the `ssh`
  command with key or agent authentication.

OpenTinker runs on macOS and Linux. On Windows, use it in a WSL window (Remote - WSL);
native Windows PHP is experimental.

## Getting started

1. Open your project and run **OpenTinker: Open Tinker Window** (the beaker icon in the
   activity bar, or the command palette). It opens a scratch file on the left and
   results on the right.
2. Write PHP and press **Cmd+Enter** (macOS) or **Ctrl+Enter**, or click **▶ Run** in
   the status bar, the editor toolbar or the results panel.

![A scratch file with a value at the end of each line, and the results panel with a model card, a table and SQL](docs/images/results.png)

The first run finds where your app runs by itself. It reads your Compose file
(including Sail, and projects that mount sub-folders such as `./app`), checks which
services are running, and falls back to local PHP. It only asks when there is more
than one real option. The chosen target shows in the status bar; click it to change.

## How runs work

- **Fresh by default.** Nothing carries over between runs: variables, imports,
  functions or classes you declare, or changes to the service container.
- **Always your latest code.** Laravel loads some files while it boots: service
  providers, models they use, routes, config and `.env`. When one of them has changed,
  OpenTinker boots the app again before the run.
- **Keep variables** carries variables over between runs, like `artisan tinker`. PHP
  can't reload a class it has already loaded, so if you edit one, the result warns that
  the run used older code and offers **Restart session**. **Clear variables** starts
  afresh without booting the app again.
- **Stop** ends a run right away, and the app stays booted for the next run.
- **Rollback** runs code in a transaction on every database connection it uses and
  undoes it, so you can try `update()` or `delete()` safely. The result lists the rows
  each table would have had inserted, updated and deleted. Rows changed by triggers and
  cascading deletes happen inside the database and are not counted, and neither are
  statements whose driver gives no reliable count; the result says how many of those
  there were. It also says when something could not be undone: a schema change, a commit
  inside the run, or a table engine without transactions. Mail, queues, files and
  external calls are not rolled back, and after-commit callbacks do not fire.
- **Fakes** (Laravel only) captures mail instead of sending it, and
  swaps in Laravel's fakes for notifications, queued and dispatched jobs, and requests
  made with Laravel's `Http` client. Each statement's card lists what it would have
  sent. Only what goes through those Laravel facades is faked: events, files and cache
  stay real, queued listeners are captured as jobs, and code that calls a service
  another way (Guzzle or curl directly, or an SDK such as Stripe, Twilio or AWS) still
  makes real requests. Together with rollback, you can try a whole workflow without
  touching anything outside the run. If a target can't fake them, OpenTinker won't run
  with fakes on.
- The switches are in the results panel, the status bar and the CodeLens on line 1. They
  are remembered for you in this workspace and never written to your project's settings.
- `dd()` shows its values and ends the run cleanly. So do `exit()` and `die`, including
  when they come from app code.

## Results

- **Inline results** at the end of each line: the value it returned, `dump()` output,
  or the error in red. Hover for the full text. Edits move or clear them.
- **PHP warnings and notices** (an undefined variable or array key) show in the results;
  deprecations don't.
- **Lazy values are left alone.** Cursors, lazy collections and generators show their
  type without being run or consumed, so `User::cursor()` doesn't query every row just
  to display it.
- **Result cards** in source order, one per statement, with timing, query count and a
  marker when the result changed since the last run of the file.
- **Eloquent models** render as cards: attributes with casts, hidden fields, loaded
  relations and unsaved changes. The raw dump is always one click away.
- **Tables** for collections and lists of arrays, with filtering and sorting.
- **Copy** any value as text, JSON, a PHP array, CSV or a Markdown table.
- **SQL** per statement with bindings and timings. Repeated query shapes are flagged as
  a possible N+1.
- **Errors** lead with the message and your scratch line. App frames open in the
  editor; vendor frames are collapsed and PsySH/OpenTinker internals are hidden.
- **Mailables, HTTP responses and HTML** preview in a sandboxed frame with scripts
  off. Remote images stay blocked until you load them, so previewing an email doesn't
  trigger its tracking pixels.
- **Variables** tab: what the last run left behind, or the kept session's variables.
- End a line with `//?` to show that value inline even when it is not the last
  statement.

Results open beside the scratch file by default. Set `opentinker.results.location` to
`panel` to put them in the bottom panel next to Terminal.

## Running code from anywhere

- **Cmd/Ctrl+Shift+Enter** runs the selection in any PHP file (and the current line in
  a scratch file). **OpenTinker: Run Selection or Line** runs the current line anywhere.
  Earlier top-level `use` statements from that file are applied without running the
  rest of it.
- **Tinker this model** (CodeLens on Eloquent models) opens a scratch file that loads
  the model and runs it.
- **Run method / Run function** (CodeLens) calls public methods and functions that take
  no required arguments.
- **OpenTinker: Run Clipboard** runs whatever you copied.
- **Snippets** are PHP files in `.tinker/snippets/` with a small header, so a team can
  commit and share them. Inputs such as `{{userId:number}}`, `{{email}}`,
  `{{active:bool}}` and `{{payload:json}}` open a form before the snippet runs.

## Targets

A target is a saved place to run code: a **Docker Compose** service, a **Docker
container**, **local PHP**, or an **SSH** server. Each target has a name, the project
path inside the runtime, an optional PHP binary and bootstrap, and a declared
environment. Manage targets with **OpenTinker: Choose Target…** or in the sidebar; the
gear opens a single form with a **Test connection** button.

![The target form, with Docker Compose, Docker container, local PHP and SSH runtimes](docs/images/targets.png)

Scratch files can remember their own target (**Choose Target for This File…**), so a
production scratch and a local scratch can be open side by side. The CodeLens on line
1 always shows which target a file runs on.

### Production safety

A target counts as production when the app's `APP_ENV` looks like production
(`production`, `prod-eu`, `prd`, `live`) or the target is declared as production. Then:

- the status bar item turns red, and scratch files get a red **PRODUCTION** band on
  line 1;
- every run asks first, and the prompt says what the code looks like it will do (saves,
  updates, deletes, raw SQL, jobs, mail, Artisan commands, cache and file writes, shell
  commands). OpenTinker reads only the code you run, not what your application's methods
  do, so it also names the calls it can't see into, such as
  `app(BillingService::class)->chargeAll()`;
- the prompt offers **Run with rollback**, which undoes that run's database changes.
  Mail, jobs and calls to other services still happen unless fakes are on, and a
  transaction on a busy production database can hold locks while the code runs.

Set `opentinker.production.confirm` in your user settings to `writes` to ask only when
the code looks like it changes something or calls code OpenTinker can't see into, or to
`never`. A project's own settings cannot change it.

An SSH target whose environment is unknown is asked about in the same way.

![A production scratch file with a red PRODUCTION band, and a dialog that names a call it can't see into and offers Run with rollback](docs/images/production.png)

The check is a heuristic that errs towards asking, not a sandbox. Code you confirm runs
with your app's full permissions.

### SSH

OpenTinker uses the system `ssh` command with key or agent authentication and strict
host key checking. It never accepts a new host key automatically, so connect once in a
terminal first. It uploads its worker to a private folder under the remote user's home.
SSH details can be imported from
[OpenVSDB](https://marketplace.visualstudio.com/items?itemName=snitzle.openvsdb);
imported targets are re-checked against OpenVSDB before every run. A database tunnel
host is often only a bastion, so set the host that actually runs the app.

### Other frameworks and plain PHP

The worker boots Laravel when `bootstrap/app.php` exists and otherwise loads Composer's
autoloader. For other frameworks, set the target's (or `opentinker.bootstrap`)
bootstrap to a PHP file that boots your app.

## AI agents

Coding agents often guess at your data and your code's behaviour. **OpenTinker: Connect
an AI Agent…** gives them a tool to check instead: `run_php` runs code in your app and
returns each statement's value, SQL, errors, and the rows and messages it would have
changed or sent. `describe_app` lists your models, their columns and relations.

Nothing is connected until you run that command. It copies a `claude mcp add` command for
Claude Code, or JSON for the MCP settings of Copilot, Cursor and other agents. The agent
uses the target you have selected in VS Code, and needs a Laravel app with a database.
**Disconnect AI Agents** turns it off for the project.

Agents get less than you do:

- Rollback and fakes are always on, and every run is fresh.
- They only run code on this computer (local PHP or Docker, never SSH), and only where
  `APP_ENV` is `local`, `dev` or `testing`.
- Code is refused when it directly runs shell commands, writes files or the cache, runs
  Artisan, changes the schema, sends raw statements, uses curl or Guzzle, or picks what
  to call while it runs.
- When code returns a model or a list of models, attributes your app hides, such as
  password hashes, are left out. A model inside another value can still show them, and so
  can SQL. Whatever a run returns goes to the agent and the AI service behind it, so use
  a database without real customer data.

**These are guard rails against mistakes, not a sandbox.** OpenTinker checks the code the
agent sends, not the code that calls. If one of your own methods writes a file or charges
a card through Stripe's SDK, that is real. Keep your agent's confirmation prompt on, and
use test credentials in your local app.

## Autocomplete in scratch files

Scratch files are ordinary PHP files, so Intelephense and other PHP extensions complete
them. **OpenTinker: Generate Model Hints** writes `.tinker/_ide_helper_models.php` from
your database schema, so `$user->` completes real columns. It uses the same approach as
`barryvdh/laravel-ide-helper`. **Check Setup** warns if Intelephense excludes the
scratch folder.

## Commands

| Command                              | What it does                                          |
| ------------------------------------ | ----------------------------------------------------- |
| Open Tinker Window                   | Latest scratch file on the left, results on the right |
| Run (Cmd/Ctrl+Enter in scratch)      | Run the scratch file, or the selection                |
| Run Selection or Line (+Shift)       | Run the selection or current line of any PHP file     |
| Run Clipboard                        | Run the clipboard contents                            |
| Stop Run                             | Stop the current run; the app stays booted            |
| Choose Target… / … for This File     | Pick, detect, add or edit targets                     |
| Run Options…                         | Set keep variables, rollback and fakes in one place   |
| Toggle Fresh / Keep Session          | Keep variables between runs, or start clean           |
| Toggle Database Rollback             | Roll back database changes after each run             |
| Toggle Fake Side Effects             | Fake mail, notifications, jobs and HTTP calls         |
| Restart Session                      | Boot the app again and clear kept variables           |
| Connect an AI Agent… / Disconnect    | Let a coding agent run code here, with limits         |
| New Scratch File / Open Scratch File | Scratch files live in `.tinker/`                      |
| Save Snippet / Run Snippet…          | Shareable snippets in `.tinker/snippets/`             |
| Search Run History                   | Search earlier runs by code, file, target or env      |
| Generate Model Hints                 | Column autocomplete for Eloquent models               |
| Follow Laravel Log                   | Tail the newest log file in an output channel         |
| Check Setup                          | Test the target and look for common problems          |
| Get Started                          | Open the walkthrough                                  |

## Settings

| Setting                             | Default      | Description                                                  |
| ----------------------------------- | ------------ | ------------------------------------------------------------ |
| `opentinker.session.mode`           | `fresh`      | `fresh`: each run starts clean. `keep`: variables carry over |
| `opentinker.database.rollback`      | `false`      | Roll back database changes after each run                    |
| `opentinker.fakeSideEffects`        | `false`      | Fake mail, notifications, jobs and HTTP calls (Laravel)      |
| `opentinker.production.confirm`     | `always`     | When to confirm production runs: `writes`, `always`, `never` |
| `opentinker.results.location`       | `beside`     | `beside` the scratch file or in the bottom `panel`           |
| `opentinker.inlineResults`          | `true`       | Show results at the end of each line                         |
| `opentinker.codeLens.runMethods`    | `true`       | Show Run method / Run function on callable methods           |
| `opentinker.codeLens.tinkerModel`   | `true`       | Show Tinker this model on Eloquent models                    |
| `opentinker.bootstrap`              | `auto`       | `auto`, `laravel`, `composer` or a bootstrap file path       |
| `opentinker.timeoutMs`              | `30000`      | Stop runs after this long (0 disables)                       |
| `opentinker.executionMode`          | `statements` | A card per statement, or one card for the whole file         |
| `opentinker.scratchDir`             | `.tinker`    | Scratch folder (snippets live in its `snippets/` folder)     |
| `opentinker.docker.workingDir`      | `/var/www`   | Default project path for new container targets               |
| `opentinker.php.binary`             | `php`        | PHP binary for local targets                                 |
| `opentinker.ssh.phpBinary`          | `php`        | PHP binary on SSH targets                                    |
| `opentinker.maxOutputBytes`         | `2097152`    | Output kept per run                                          |
| `opentinker.history.maxEntries`     | `50`         | Runs kept in history                                         |
| `opentinker.history.persistResults` | `false`      | Keep results across reloads (they may contain app data)      |

### Keyboard shortcuts

Cmd/Ctrl+Enter is bound only in scratch files, and Cmd/Ctrl+Shift+Enter in scratch
files and wherever PHP is selected. Other keymap extensions can take these keys (the IntelliJ IDEA keymap binds
Cmd/Ctrl+Enter to "insert line break"). **Check Setup** detects this and copies a
keybinding for you to paste into `keybindings.json`:

```json
{
    "key": "cmd+enter",
    "command": "opentinker.run",
    "when": "editorTextFocus && opentinker.isScratch"
}
```

The Xdebug extension's "Run PHP File" button runs host PHP without your app. In scratch
files, use OpenTinker's own Run button in the editor toolbar.

## Privacy and security

- OpenTinker runs arbitrary PHP in your application, with the same power as
  `php artisan tinker`. It only works in trusted workspaces and never runs code without
  an explicit action. An AI agent can only run code in a project after you connect it;
  see [AI agents](#ai-agents).
- It has no telemetry and makes no network requests of its own. It talks only to the
  runtime you choose: a local PHP process, `docker`, or `ssh`.
- Targets and run history (code and run details) are kept in VS Code's workspace
  storage on your machine. Results stay in memory unless you turn on
  `opentinker.history.persistResults`; turning it off again deletes them.
- Scratch files live in `.tinker/` in your project. OpenTinker offers to add it to
  `.gitignore`, while letting shared snippets in `.tinker/snippets/` be committed.

Please report security issues privately; see [SECURITY.md](SECURITY.md).

## Known limitations

- One project per window: in a multi-root workspace OpenTinker uses the first folder
  that contains `artisan`, else `composer.json`.
- Rollback covers Laravel's database connections. Code that opens its own (`new PDO`) is
  not covered.
- Files changed in `vendor/` by hand are not noticed until you restart the session.
  Changes made by Composer are.
- Without `pcntl`, fresh runs restart PHP each time and a stopped run restarts the
  worker.

## Contributing

Bug reports and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for
how to build and test OpenTinker, and the [roadmap](docs/roadmap.md) for what's next.

## License

[MIT](LICENSE). OpenTinker is built on [PsySH](https://psysh.org). It is an independent
project and is not affiliated with or endorsed by Laravel. Laravel is a trademark of
Laravel Holdings Inc.
