# Run your first scratch file

**Open the Tinker window.** A scratch file opens on the left and its results on the
right. Scratch files live in `.tinker/` and stay out of git.

**Write PHP and press Cmd+Enter** (**Ctrl+Enter**). Each line's value appears at the end
of the line, and the results panel shows a card per statement:

```php
<?php

$user = User::with('posts')->first();   // a model card, with its SQL
$user->posts->pluck('title');           // a table
$user->posts->count() //?               // end a line with //? to see its value inline
```

**Every run starts fresh.** Laravel boots once and each run forks from it, so nothing
leaks between runs. If you change code it loaded while booting, it boots again first.
Turn on **Keep variables** in the results panel for a REPL.
