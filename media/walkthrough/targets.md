# Choose where code runs

**The first run finds your app.** OpenTinker reads your Compose file (Sail included),
checks which containers are running, and falls back to local PHP. It only asks when
there is more than one real option.

**Targets** can be a Docker Compose service, a running container, local PHP or an SSH
server. The status bar shows the current one; click it to change, add or edit targets.

**One file, one target.** A scratch file can remember its own target, so
`staging-check.php` always runs on staging whatever the workspace default is.

**Production turns red.** A target whose `APP_ENV` looks like production gets a red
status bar item and a banner at the top of the scratch file.
