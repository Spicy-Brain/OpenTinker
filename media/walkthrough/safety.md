# Try changes safely

**Rollback** runs your code inside a database transaction on every connection it uses
and rolls it back afterwards. If something could not be undone, such as a schema change
or a commit inside the run, the result says so.

**Fake side effects** captures what goes through Laravel's `Mail`, `Notification`,
`Bus`, `Queue` and `Http` facades and shows what each statement would have sent, with a
preview of each email. Code that talks to a service another way (its own SDK, Guzzle,
curl) is **not** faked, and neither are files, cache or events.

**On production**, OpenTinker asks before every run and lists what the code looks like
it will do. Change that with `opentinker.production.confirm` in your user settings.
