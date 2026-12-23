# Try changes safely

**Rollback** runs your code inside a database transaction on every connection it uses
and rolls it back afterwards. The result says what was undone:

```text
Rolled back, nothing was saved
orders: 1 updated, 8 deleted            [ Run and keep changes ]
```

If something could not be undone, such as a schema change or a commit inside the run, the
result says so.

**Fakes** captures what goes through Laravel's `Mail`, `Notification`,
`Bus`, `Queue` and `Http` facades and shows what each statement would have sent, with a
preview of each email. Code that talks to a service another way (its own SDK, Guzzle,
curl) is **not** faked, and neither are files, cache or events.

**On production**, OpenTinker asks before every run. It says what the code looks like it
will do, names the calls it can't see into, and offers **Run with rollback**. Change when
it asks with `opentinker.production.confirm` in your user settings.
