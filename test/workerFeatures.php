<?php

declare(strict_types=1);

// Load the worker's pure classes without booting an app. The runtime is
// covered by test/integration/worker.php against real projects.
foreach (['Protocol', 'TempDir', 'SourceCode', 'FileImports', 'ImportAliases', 'StatementSplitter', 'TokenRewriter', 'Values', 'ErrorFormatter', 'Runner', 'ModelHints'] as $class) {
    require __DIR__ . "/../worker/src/{$class}.php";
}

$runnerClass = new ReflectionClass('OpenTinker\\Runner');
$runner = $runnerClass->newInstanceWithoutConstructor();
$markers = $runner->magicLines("<?php\n\$value = 1; //?\n\$text = '//?';\n");
if ($markers !== [2 => 'value']) throw new RuntimeException('Magic comment parsing failed');
// A comparison is not an assignment: `//?` then shows the expression, not the variable.
if ($runner->magicLines("<?php\n\$a == 1; //?\n\$b .= 'x'; //?\n\$c === 2; //?\n") !== [2 => '', 3 => 'b', 4 => '']) {
    throw new RuntimeException('A comparison was taken for an assignment');
}

$table = OpenTinker\Values::table([['name' => 'Ada', 'count' => 2], ['name' => 'Lin', 'count' => 3]]);
if ($table['columns'] !== ['name', 'count'] || $table['rows'][1] !== ['Lin', '3']) {
    throw new RuntimeException('Table conversion failed');
}
$preview = OpenTinker\Values::preview('<h1>Hello</h1>');
if ($preview['kind'] !== 'html') throw new RuntimeException('HTML preview detection failed');

$rewritten = OpenTinker\TokenRewriter::rewrite('<?php $html = "<?php and ?>";');
if (!str_contains($rewritten, '"<?php and ?>"')) {
    throw new RuntimeException('Token rewrite changed a quoted PHP tag');
}

$imports = OpenTinker\FileImports::extract(<<<'PHP'
<?php
namespace App\Http;
use App\Models\User as Person;
use App\Services\{Mailer, Reports\Report};
use function App\Support\format_name;
use const App\Support\DEFAULT_LIMIT;
class Example {
    use SomeTrait;
}
$callback = function () use ($captured) {};
Person::first();
namespace Other;
use Other\Model;
PHP, 12);
if ($imports !== [
    'use App\Models\User as Person;',
    'use App\Services\{Mailer, Reports\Report};',
    'use function App\Support\format_name;',
    'use const App\Support\DEFAULT_LIMIT;',
]) throw new RuntimeException('Active-file import extraction failed');
if (OpenTinker\FileImports::extract("<?php\nuse Foo\\Bar;\nBar::first();", 2) !== []) {
    throw new RuntimeException('Future import was included');
}
if (OpenTinker\FileImports::valid('use Foo\Bar; echo "bad";')) {
    throw new RuntimeException('Unsafe import was accepted');
}
if (!OpenTinker\FileImports::valid('use Foo\{Bar, Baz as Alias};')) {
    throw new RuntimeException('Valid group import was rejected');
}
$bracketed = OpenTinker\FileImports::extract(<<<'PHP'
<?php
namespace First {
    use First\Thing;
    Thing::first();
}
namespace Second {
    use Second\Thing as Item;
    Item::first();
}
PHP, 8);
if ($bracketed !== ['use Second\Thing as Item;']) {
    throw new RuntimeException('Bracketed namespace imports leaked between scopes');
}
// "{$a}" and "${a}" open a brace with their own tokens; the depth must survive them.
$interpolated = OpenTinker\FileImports::extract(<<<'PHP'
<?php
namespace App;
use App\Models\User;
function label($a) { return "{$a} and ${a}"; }
use App\Models\Post;
label(1);
PHP, 6);
if ($interpolated !== ['use App\Models\User;', 'use App\Models\Post;']) {
    throw new RuntimeException('String interpolation dropped imports: ' . json_encode($interpolated));
}


// Re-running imports needs PsySH, which lives in the host app. Point
// OPENTINKER_APP_AUTOLOAD at a Laravel app's vendor/autoload.php to include it.
$appAutoload = getenv('OPENTINKER_APP_AUTOLOAD');
if (is_string($appAutoload) && $appAutoload !== '') {
    require $appAutoload;
    $split = OpenTinker\StatementSplitter::split("use Illuminate\\Support\\{Arr, Collection as Coll};\nArr::first([7]);\n");
    if (array_column($split['statements'], 'code') !== ['use Illuminate\\Support\\{Arr, Collection as Coll};', "Arr::first([7]);"]
        || $split['statements'][0]['import'] !== true) {
        throw new RuntimeException('Group import was split at its brace');
    }
    if (OpenTinker\StatementSplitter::split("namespace App;\n\$a = 1;\n")['safe'] !== false) {
        throw new RuntimeException('A namespaced file was split');
    }

    // A return outside a function ends the file, so everything from its
    // statement on runs as one piece. A return inside a function does not.
    $guarded = OpenTinker\StatementSplitter::split("\$a = 1;\nif (! \$a) {\n    return;\n}\n\$b = 2;\n\$c = 3;\n");
    if (array_column($guarded['statements'], 'line') !== [1, 2] || ! str_ends_with($guarded['statements'][1]['code'], '$c = 3;')) {
        throw new RuntimeException('A top-level return did not end the split: ' . json_encode($guarded));
    }
    $bare = OpenTinker\StatementSplitter::split("\$a = 1;\nreturn \$a;\n\$b = 2;");
    if (array_column($bare['statements'], 'code') !== ['$a = 1;', "return \$a;\n\$b = 2;"]) {
        throw new RuntimeException('A bare return did not end the split: ' . json_encode($bare));
    }
    $inner = OpenTinker\StatementSplitter::split("\$f = function () { return 1; };\n\$g = fn () => 2;\nclass A { function b() { return 3; } }\n\$h = 4;");
    if (count($inner['statements']) !== 4) {
        throw new RuntimeException('A return inside a function stopped the split');
    }

    // A lazy collection must be shown by type: counting it would run its (here endless) source.
    $endless = Illuminate\Support\LazyCollection::make(function () { while (true) { yield 1; } });
    if (OpenTinker\Values::short($endless) !== 'Illuminate\\Support\\LazyCollection'
        || (OpenTinker\Values::copyFormats($endless)['json'] ?? null) !== '"Illuminate\\\\Support\\\\LazyCollection"'
        || OpenTinker\Values::table($endless) !== null) {
        throw new RuntimeException('A lazy collection was iterated');
    }
    if (OpenTinker\Values::short(collect([1, 2])) !== 'Illuminate\\Support\\Collection(2)') {
        throw new RuntimeException('An eager collection lost its count');
    }

    $cleaner = new Psy\CodeCleaner();
    $cleaner->clean(['use Illuminate\Support\Str; use Illuminate\Support\{Arr, Collection as Coll};']);
    $rerun = "use Illuminate\\Support\\Str;\nuse Illuminate\\Support\\{Arr, Collection as Coll};\nStr::upper('x');\n";
    $kept = OpenTinker\ImportAliases::withoutKnown($cleaner, $rerun);
    // PsySH rejects re-declared imports from the release that started tracking
    // them: by type since 0.12.22, in one flat list just before that.
    $tracks = method_exists($cleaner, 'getAliasesByTypeForNamespace') || method_exists($cleaner, 'getAliasesForNamespace');
    $expected = $tracks ? "Str::upper('x');" : trim($rerun);
    if (substr_count($kept, "\n") !== 3 || trim($kept) !== $expected) {
        throw new RuntimeException('Known imports were not handled on re-run');
    }
    $changed = "use Illuminate\\Support\\Stringable as Str;\n";
    if (OpenTinker\ImportAliases::withoutKnown($cleaner, $changed) !== $changed) {
        throw new RuntimeException('A changed import was dropped');
    }
    if ($tracks) {
        // What was kept must be something PsySH accepts on the second run.
        $cleaner->clean([$kept]);
    }
    echo "Import re-run checks passed\n";

    // Displaying a model reads raw attributes: no accessor, no $appends, and
    // nothing hidden. toArray() would run app code, and that code may query.
    $probe = new class(['name' => 'Ada', 'token' => 'secret']) extends Illuminate\Database\Eloquent\Model {
        public static int $accessed = 0;
        protected $guarded = [];
        protected $hidden = ['token'];
        protected $appends = ['costly'];
        public function getCostlyAttribute() { self::$accessed++; return 'computed'; }
        public function getNameAttribute($value) { self::$accessed++; return strtoupper($value); }
    };
    $table = OpenTinker\Values::table(collect([$probe, $probe]));
    $copy = OpenTinker\Values::copyFormats(collect([$probe]));
    $card = array_column(OpenTinker\Values::model($probe)['attributes'], null, 'name');
    if ($table['columns'] !== ['name'] || $table['rows'][0] !== ['Ada'] || ($copy['json'] ?? '') !== "[\n    {\n        \"name\": \"Ada\"\n    }\n]"
        || $probe::$accessed !== 0 || $card['token']['hidden'] !== true || $card['token']['value'] !== '' || $card['name']['value'] !== 'Ada') {
        throw new RuntimeException('A model was not displayed from its raw attributes: ' . json_encode([$table, $copy, $card, $probe::$accessed]));
    }
    // A collection is converted item by item, so the budget stops it early.
    $converted = 0;
    $many = collect(array_fill(0, 5000, new class($converted) implements Illuminate\Contracts\Support\Arrayable {
        public function __construct(private int &$count) {}
        public function toArray() { $this->count++; return ['text' => str_repeat('y', 1000)]; }
    }));
    if (OpenTinker\Values::copyFormats($many) !== [] || $converted > 300) {
        throw new RuntimeException("A large collection was converted in full before the budget applied ({$converted} items)");
    }

    // Laravel 11+ declares casts in a casts() method, merged in by the constructor.
    $withCasts = (new ReflectionClass(get_class(new class extends Illuminate\Database\Eloquent\Model {
        protected $casts = ['a' => 'int'];
        protected function casts(): array { return ['meta' => 'array', 'items' => [Illuminate\Database\Eloquent\Casts\AsCollection::class, 'App\\Item']]; }
    })))->newInstanceWithoutConstructor();
    $casts = (new ReflectionMethod(OpenTinker\ModelHints::class, 'casts'))->invoke(null, $withCasts);
    if (($casts['meta'] ?? null) !== 'array' || ($casts['a'] ?? null) !== 'int' || ($casts['items'] ?? null) !== 'Illuminate\\Database\\Eloquent\\Casts\\AsCollection:App\\Item') {
        throw new RuntimeException('casts() was not read for model hints: ' . json_encode($casts));
    }
    echo "Model display checks passed\n";
}

$rewritten = OpenTinker\TokenRewriter::rewrite('dd($a); $c->dd(); Foo::dd(1); exit(2);');
if (! str_contains($rewritten, '\\OpenTinker\\Dd::call($a)') || ! str_contains($rewritten, '$c->dd()') || ! str_contains($rewritten, 'Foo::dd(1)') || ! str_contains($rewritten, 'ExitCalledException')) {
    throw new RuntimeException('dd/exit rewrite failed: ' . $rewritten);
}
// A bare exit takes no argument; whatever follows it must survive the rewrite.
foreach ([
    'match ($x) { 1 => exit, default => 2 };',
    'foo($x ?: exit);',
    '$a = [exit, 1];',
    'die("bye");',
    'exit /* why */ (3);',
    '$f = fn () => exit;',
] as $source) {
    $rewritten = OpenTinker\TokenRewriter::rewrite($source);
    try {
        token_get_all('<?php ' . $rewritten, TOKEN_PARSE);
    } catch (ParseError $error) {
        throw new RuntimeException("exit rewrite broke '{$source}': {$rewritten}");
    }
    if (! str_contains($rewritten, 'ExitCalledException')) {
        throw new RuntimeException("exit was not rewritten in '{$source}'");
    }
}
if (OpenTinker\TokenRewriter::rewrite('new dd(1);') !== 'new dd(1);') {
    throw new RuntimeException('new dd() was rewritten');
}
// A comment between the arrow and the name does not make it the helper.
foreach (['$c-> /* c */ dd();', "\$c->\n    // why\n    dd();", 'Foo:: /* c */ dd(1);'] as $source) {
    if (OpenTinker\TokenRewriter::rewrite($source) !== $source) {
        throw new RuntimeException("A method call was rewritten: {$source}");
    }
}
if (! str_contains(OpenTinker\TokenRewriter::rewrite('dd /* c */ ($a);'), '\\OpenTinker\\Dd::call /* c */ ($a)')) {
    throw new RuntimeException('dd() followed by a comment was not rewritten');
}

// Windows paths: vendor and internal frames are recognised with either separator.
$formatter = new OpenTinker\ErrorFormatter('C:\\app', 'C:\\ot\\worker.php');
$frame = new ReflectionMethod($formatter, 'frame');
if ($frame->invoke($formatter, 'C:\\app\\vendor\\laravel\\framework\\src\\Foo.php', 3, 'Foo->bar', 1)['kind'] !== 'vendor'
    || $frame->invoke($formatter, 'C:\\app\\app\\Models\\User.php', 3, 'User->x', 1)['kind'] !== 'app'
    || $frame->invoke($formatter, 'C:\\app\\vendor\\psy\\psysh\\src\\Shell.php', 3, 'x', 1) !== null
    || $frame->invoke($formatter, 'C:/ot/worker.php', 3, 'x', 1) !== null
    || $frame->invoke(new OpenTinker\ErrorFormatter('/srv/app', '/tmp/worker.php'), '/srv/app/vendor/x/y.php', 3, 'x', 1)['kind'] !== 'vendor') {
    throw new RuntimeException('Windows paths were not classified');
}

// dd() and exit end a run even from inside catch (Exception); the runner also
// sees one caught by catch (Throwable).
OpenTinker\ExitCalledException::$raised = null;
try {
    OpenTinker\Dd::call();
} catch (Exception) {
    throw new RuntimeException('dd() was caught as an Exception');
} catch (Error $error) {
    if (! $error instanceof OpenTinker\ExitCalledException || OpenTinker\ExitCalledException::$raised !== $error) {
        throw new RuntimeException('dd() did not record itself');
    }
}

// Showing a value must not use it up.
$generator = (function () { yield 1; yield 2; })();
OpenTinker\Values::short($generator);
OpenTinker\Values::table($generator);
if (OpenTinker\Values::copyFormats($generator) !== ['json' => '"Generator"', 'php' => "'Generator'"] || iterator_to_array($generator) !== [1, 2]) {
    throw new RuntimeException('A generator was consumed while being shown');
}
$failing = new class implements Stringable {
    public function __toString(): string { throw new RuntimeException('no'); }
};
if (OpenTinker\Values::short($failing) !== 'Stringable@anonymous') {
    throw new RuntimeException('A throwing __toString escaped short()');
}

// Views stay bounded.
$huge = str_repeat('x', 5_000_000);
if (mb_strlen(OpenTinker\Values::short($huge)) !== 120 || OpenTinker\Values::copyFormats($huge) !== [] || OpenTinker\Values::copyFormats(array_fill(0, 1000, str_repeat('y', 1000))) !== []) {
    throw new RuntimeException('Oversized values were not skipped');
}
$wide = OpenTinker\Values::table(array_fill(0, 500, array_fill_keys(range(1, 30), str_repeat('z', 2000))));
if (! $wide['truncated'] || strlen(json_encode($wide['rows'])) > 600_000) {
    throw new RuntimeException('Table was not bounded');
}

// Private temp dirs are fresh, 0700, never reused, and removed without following symlinks.
$outside = sys_get_temp_dir() . '/opentinker-feature-' . bin2hex(random_bytes(4));
mkdir($outside);
touch("{$outside}/keep");
$dir = OpenTinker\TempDir::create(sys_get_temp_dir());
$other = OpenTinker\TempDir::create(sys_get_temp_dir());
if ($dir === null || $other === null || $other === $dir || ! is_dir($dir) || (fileperms($dir) & 0777) !== 0700) {
    throw new RuntimeException('Private temp dir was not created privately');
}
OpenTinker\TempDir::remove($other);
symlink($outside, "{$dir}/link");
touch("{$dir}/history");
OpenTinker\TempDir::remove($dir);
if (file_exists($dir) || ! file_exists("{$outside}/keep")) {
    throw new RuntimeException('Private temp dir was not removed safely');
}

// A killed worker leaves its dir behind; sweep() removes old ones that are ours
// and unused, and nothing else.
$parent = sys_get_temp_dir() . '/opentinker-feature-' . bin2hex(random_bytes(4));
mkdir($parent);
$own = OpenTinker\TempDir::create($parent);
$stale = OpenTinker\TempDir::create($parent);
$inUse = OpenTinker\TempDir::create($parent);
$recent = OpenTinker\TempDir::create($parent);
$hold = OpenTinker\TempDir::hold($inUse);
touch("{$stale}/history");
symlink($outside, "{$stale}/link");
mkdir("{$parent}/opentinker-notours");
symlink($outside, "{$parent}/opentinker-" . str_repeat('e', 16));
foreach ([$stale, $inUse, "{$parent}/opentinker-notours"] as $old) {
    touch($old, time() - 2 * 86400);
}
$swept = OpenTinker\TempDir::sweep($parent, $own);
if ($swept !== 1 || file_exists($stale) || ! is_dir($inUse) || ! is_dir($recent) || ! is_dir("{$parent}/opentinker-notours") || ! file_exists("{$outside}/keep")) {
    throw new RuntimeException('Stale temp dirs were not swept safely');
}
fclose($hold);
touch($inUse, time() - 2 * 86400);
if (OpenTinker\TempDir::sweep($parent, $own) !== 1 || file_exists($inUse)) {
    throw new RuntimeException('A temp dir was kept after its worker let go of it');
}
unlink("{$parent}/opentinker-" . str_repeat('e', 16));
rmdir("{$parent}/opentinker-notours");
OpenTinker\TempDir::remove($parent);

unlink("{$outside}/keep");
rmdir($outside);

// Generated model hints only ever contain plain identifiers.
$hints = OpenTinker\ModelHints::render([
    'App\\Models\\User' => ['id' => 'int', 'x */ } echo 1; /*' => 'string', 'meta' => '\\Illuminate\\Support\\Collection|null', 'bad' => 'int */'],
    'App\\Models\\{Evil}' => ['id' => 'int'],
]);
try {
    token_get_all($hints['php'], TOKEN_PARSE);
} catch (ParseError $error) {
    throw new RuntimeException('Model hints are not valid PHP: ' . $error->getMessage());
}
if ($hints['count'] !== 1 || str_contains($hints['php'], 'echo') || ! str_contains($hints['php'], '@property \\Illuminate\\Support\\Collection|null $meta') || count($hints['skipped']) !== 3) {
    throw new RuntimeException('Model hints kept an unusual name: ' . json_encode($hints));
}
if (OpenTinker\Values::short("line one\nline two") !== 'line one↵line two') {
    throw new RuntimeException('Short value formatting failed');
}
$copy = OpenTinker\Values::copyFormats(['a' => [1, true]]);
if (! str_contains($copy['php'] ?? '', "'a' => [") || ! str_contains($copy['json'] ?? '', '"a"')) {
    throw new RuntimeException('Copy formats failed');
}

echo "Worker feature checks passed\n";
