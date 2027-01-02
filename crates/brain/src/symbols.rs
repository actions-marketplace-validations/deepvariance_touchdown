//! Finds definitions with one small pattern set per language.

use regex::Regex;
use std::path::Path;
use std::sync::OnceLock;

#[derive(Clone, Debug, PartialEq)]
pub struct Definition {
    pub name: String,
    pub line: u32,
}

struct Rules {
    name: &'static str,
    extensions: &'static [&'static str],
    pattern: &'static str,
}

const RULES: &[Rules] = &[
    Rules {
        name: "Terraform",
        extensions: &["tf"],
        pattern: r#"^\s*(?:resource|data)\s+"[^"]+"\s+"([^"]+)"\s*\{|^\s*(?:module|variable|output)\s+"([^"]+)"\s*\{"#,
    },
    Rules {
        name: "Dart",
        extensions: &["dart"],
        pattern: r#"^\s*(?:(?:abstract|base|final|interface|sealed)\s+)*(?:mixin\s+class|class|mixin|enum)\s+([A-Za-z_]\w*)|^\s*extension\s+(?:type\s+(?:const\s+)?)?([A-Za-z_]\w*)\s*(?:<.*>)?\s*(?:\(|on\b)|^\s*typedef\s+(?:[\w<>,?. \[\]]+\s+)?([A-Za-z_]\w*)\s*(?:<[^=]*>)?\s*[=(]|^(?:external\s+)?[A-Za-z_][\w<>,?. \[\]]*\s+([A-Za-z_]\w*)\s*(?:<[^()]*>)?\s*\((?:[^;]*$|[^()]*\)\s*(?:async\*?|sync\*?)?\s*(?:=>|\{))|^(main)\s*\("#,
    },
    Rules {
        name: "Rust",
        extensions: &["rs"],
        pattern: r#"^\s*(?:#\[.*?\]\s*)*(?:pub(?:\([^)]*\))?\s+)?(?:default\s+)?(?:const\s+)?(?:async\s+)?(?:(?:unsafe|safe)\s+)?(?:extern\s+(?:"[^"]*"\s+)?)?(?:fn|struct|enum|trait|type|mod|union|macro_rules!|const|static)\s+(?:(?:mut|ref)\s+)?(?:r#)?([A-Za-z_]\w*)"#,
    },
    Rules {
        name: "Python",
        extensions: &["py", "pyi"],
        pattern: r"^\s*(?:async\s+)?(?:def|class)\s+([A-Za-z_]\w*)\s*[(:\[]|^([A-Z][A-Z0-9_]{2,})\s*(?::[^=]+)?=",
    },
    Rules {
        name: "JavaScript/TypeScript",
        extensions: &["js", "jsx", "mjs", "cjs", "ts", "tsx", "mts", "cts", "vue", "svelte"],
        pattern: r"^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?|class|interface|type|(?:const\s+)?enum|namespace)\s+([A-Za-z_$][\w$]*)|^(?:export\s+)?(?:declare\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)|^(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=(?:[^=]|$)|^[A-Za-z_$][\w$.]*\.prototype\.([A-Za-z_$][\w$]*)\s*=(?:[^=]|$)",
    },
    Rules {
        name: "Go",
        extensions: &["go"],
        pattern: r"^(?:func\s+(?:\([^)]*\)\s*)?|type\s+|var\s+|const\s+)([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)",
    },
    Rules {
        name: "Java/Kotlin/C#",
        extensions: &["java", "kt", "kts", "cs", "scala"],
        pattern: r"^\s*(?:[a-z-]+\s+)*(?:class|@?interface|enum|record|trait|struct|def|typealias)\s+([A-Za-z_]\w*)|^\s*(?:[a-z]+\s+)*object\s+([A-Za-z_]\w*)\s*(?:[{:(]|extends\b|with\b|$)|^\s*(?:[a-z]+\s+)*const\s+val\s+([A-Za-z_]\w*)|^(?:[a-z]+\s+)*va[lr]\s+(?:<.*?>\s+)?(?:(?:[A-Za-z_]\w*(?:<[^:=]*>)?\??\.)+)?([A-Za-z_]\w*)|^\s+(?:(?:public|private|protected)\s+)?(?:static\s+final|final\s+static)\s+[\w<>\[\],.? ]+\s+([A-Za-z_]\w*)\s*=|^\s*(?:@\w+(?:\([^)]*\))?\s+)*(?:[a-z]+\s+)*fun\s+(?:<.*?>\s+)?(?:[\w<>?, *.:]*\.)?([A-Za-z_]\w*)\s*\(|^\s+(?:(?:public|private|protected|internal|static|final|override|async|virtual|abstract|synchronized)\s+)+[\w<>\[\],.? ]+\s+([A-Za-z_]\w*)\s*\(",
    },
    Rules {
        name: "C/C++",
        extensions: &["c", "h", "cc", "cpp", "cxx", "hpp", "hh", "m", "mm"],
        // Objective-C `NS_ENUM`/`NS_OPTIONS` must come before the C function rule so `NS_ENUM` is not
        // taken for a function name. `@protocol` excludes forward declarations like `@protocol Named;`,
        // and Objective-C methods must start in column one so indented `-` expressions are skipped.
        pattern: r"^\s*(?:typedef\s+)?(?:struct|class|enum|union|namespace)\s+([A-Za-z_]\w*)\s*[:{]|^\s*typedef\s+(?:NS_ENUM|NS_OPTIONS|NS_CLOSED_ENUM)\s*\([^,)]+,\s*([A-Za-z_]\w*)\s*\)|^\s*@(?:interface|implementation)\s+([A-Za-z_]\w*)|^\s*@protocol\s+([A-Za-z_]\w*)(?:\s*<|\s*\{|\s*(?://|/\*|$))|^[+-]\s*\([^()]*(?:\([^()]*\)[^()]*)*\)\s*([A-Za-z_]\w*)|^#define\s+([A-Za-z_]\w*)|^[A-Za-z_][\w\s*&:<>,]*?[\s*&]([A-Za-z_][\w:~]*)\s*\([^;]*(?:\{.*)?$|^([A-Za-z_]\w*(?:::~?\w+)+)\s*\([^;]*(?:\{.*)?$",
    },
    Rules {
        name: "Swift",
        extensions: &["swift"],
        pattern: r"^\s*(?:@\w+\s+)*(?:[a-z]+\s+)*(?:func|class|struct|enum|protocol|actor|extension|typealias)\s+([A-Za-z_]\w*)",
    },
    Rules {
        name: "Protocol Buffers",
        extensions: &["proto"],
        pattern: r"^\s*(?:message|enum|service)\s+([A-Za-z_]\w*)\s*(?:\{|//|/\*|$)|^\s*rpc\s+([A-Za-z_]\w*)\s*\(",
    },
    Rules {
        name: "Ruby",
        extensions: &["rb", "rake"],
        pattern: r"^\s*(?:def\s+(?:self\.)?|class\s+|module\s+)([A-Za-z_]\w*(?:::\w+)*[?!]?)",
    },
    Rules {
        name: "Crystal",
        extensions: &["cr"],
        // `private`, `protected` and `abstract` may stand before a definition. A def name drops a
        // leading `self.` or `String.` and keeps a trailing `?` or `!`; operators such as `def +` and
        // `def self.[]` are left out.
        // Constants, enum members, `getter`/`property` and the `fun` lines of a `lib` are no
        // definitions here, and neither is `record = text.lines` inside a method. A type name starts
        // with a capital, a macro name may not.
        pattern: r"^\s*(?:(?:private|protected|abstract)\s+)*(?:module|class|struct|enum|record|alias|annotation|lib)\s+([A-Z][\w:]*)|^\s*(?:(?:private|protected|abstract)\s+)*def\s+(?:(?:self|[A-Z][\w:]*)\.)?([A-Za-z_]\w*[?!]?)(?:[\s(;=]|$)|^\s*(?:private\s+)?macro\s+([A-Za-z_]\w*[?!]?)",
    },
    Rules {
        name: "PHP",
        extensions: &["php"],
        pattern: r"^\s*(?:[a-z]+\s+)*(?:function|class|interface|trait|enum)\s+&?([A-Za-z_]\w*)",
    },
    Rules {
        name: "Shell",
        extensions: &["sh", "bash", "zsh"],
        pattern: r"^\s*(?:function\s+)?([A-Za-z_][\w-]*)\s*\(\)|^\s*function\s+([A-Za-z_][\w-]*)(?:\s*$|\s+[#{])",
    },
    Rules {
        name: "Lua",
        extensions: &["lua"],
        pattern: r"^\s*(?:local\s+)?function\s+([A-Za-z_][\w.:]*)|^\s*(?:local\s+)?([A-Za-z_][\w.:]*)\s*=\s*function\b",
    },
    Rules {
        name: "Elixir",
        extensions: &["ex", "exs"],
        pattern: r"^\s*(?:defp?|defmodule|defmacrop?|defguardp?|defprotocol|defdelegate)\s+([A-Za-z_][\w.?!]*)",
    },
    Rules {
        name: "Haskell",
        extensions: &["hs"],
        pattern: r"^(?:data|newtype|type|class(?:\s+[^=-]+=>)?)\s+([A-Z][\w']*)|^([a-z_][\w']*)\s*::",
    },
    Rules {
        name: "Julia",
        extensions: &["jl"],
        pattern: r"^\s*(?:bare)?module\s+([A-Za-z_]\w*)|^\s*abstract\s+type\s+([A-Za-z_]\w*)|^\s*(?:(?:\w+\.)?@\w+\s+)*(?:mutable\s+)?struct\s+([A-Za-z_]\w*)|^\s*(?:(?:\w+\.)?@\w+\s+)*function\s+(?:[A-Za-z_]\w*\.)*([A-Za-z_]\w*!?)(?:[\s({]|$)|^\s*macro\s+([A-Za-z_]\w*!?)",
    },
    Rules {
        name: "Gleam",
        extensions: &["gleam"],
        pattern: r"^(?:pub\s+)?(?:(?:opaque\s+)?type|const|fn)\s+([A-Za-z_]\w*)",
    },
    Rules {
        name: "Perl",
        extensions: &["pl", "pm"],
        // Only a name in column one, so that the POD examples and a `sub` inside
        // another one are left out. After the name, prototype and attributes comes `{`, a comment or
        // the end of the line, which drops `sub later;` and `sub later($$);`. Parameters may go on in
        // the next line. `use constant NAME =>` takes one name; `use constant { ... }` is not wanted.
        pattern: r"^package\s+([A-Za-z_]\w*(?:(?:::|')\w+)*)|^use\s+constant\s+([A-Za-z_]\w*)\s*=>|^sub\s+([A-Za-z_]\w*(?:(?:::|')\w+)*)\s*(?:(?:\([^)]*\)\s*)?(?::[^{;]*)?(?:[{#]|$)|\([^;{]*(?:\{|$))",
    },
    Rules {
        name: "R",
        extensions: &["r"],
        // Only a name in column one, so that a helper inside a function is left out; `function` must
        // follow on the same line. `\(x)` is short for `function(x)`.
        pattern: r"^([A-Za-z.][\w.]*)\s*(?:<-|=)\s*(?:function\s*\(|\\\()",
    },
    Rules {
        name: "Solidity",
        extensions: &["sol"],
        // `constructor`, `receive` and `fallback` have no name, and constants and variables are left out.
        pattern: r"^\s*(?:abstract\s+)?(?:contract|interface|library|struct|enum|event|error|modifier|function)\s+([A-Za-z_$][\w$]*)",
    },
    Rules {
        name: "PowerShell",
        extensions: &["ps1", "psm1"],
        // The hyphen belongs to a name; `script:` and `global:` in front of it do not. Methods in a class
        // start with a type, not a keyword, so they are left out.
        pattern: r"(?i)^\s*(?:function|filter|class|enum)\s+(?:(?:script|global|local|private):)?([A-Za-z_][\w-]*)",
    },
    Rules {
        name: "Erlang",
        extensions: &["erl", "hrl"],
        // A function clause starts in column one with a small letter, so that a call such as
        // `io:format` stands further in and gives nothing. A macro, record or type is named by its
        // attribute; `-module`, `-export` and `-spec` name nothing.
        pattern: r"^([a-z][\w@]*)\s*\(|^\s*-(?:define|record)\(\s*([A-Za-z_][\w@]*)|^\s*-(?:type|opaque)\s+([A-Za-z_][\w@]*)\s*\(",
    },
    Rules {
        name: "F#",
        extensions: &["fs", "fsi", "fsx"],
        // Only the start of a line, so a nested `let` and a member give nothing. Words such as
        // `rec`, `inline`, `mutable` and `private` can stand before the name. An operator or
        // an active pattern starts with `(` where a name would be, so a part without a group in
        // front takes those lines first and they give nothing.
        pattern: r"^(?:module|namespace)\s+(?:(?:rec|internal|private|public)\s+)*([A-Za-z_][\w.']*)|^type\s+(?:(?:internal|private|public)\s+)*([A-Za-z_][\w']*)|^exception\s+([A-Za-z_][\w']*)|^let\s+(?:(?:rec|inline|mutable|internal|private|public)\s+)+\(|^let\s+(?:(?:rec|inline|mutable|internal|private|public)\s+)*([A-Za-z_][\w']*)",
    },
    Rules {
        name: "Nim",
        extensions: &["nim", "nims"],
        // Routines and one-line types in column one, so that a helper inside a routine is left out. The
        // names of a `type` block are in `MEMBERS`. The `*` after a name exports it.
        pattern: r"^(?:proc|func|method|iterator|template|macro|converter|type)\s+([A-Za-z_]\w*)",
    },
    Rules {
        name: "OCaml",
        extensions: &["ml", "mli"],
        // Column one only, so that a helper inside a function or a member of a module is left out. A type's
        // parameters (`'a`, `_`, `+'a`, `('k, 'v)`) and `rec` come before the name, and a name may end in `'`.
        // `let open M in` names nothing.
        pattern: r"^(?:type|and)\s+(?:nonrec\s+)?(?:(?:[-+!]?(?:'[a-z_]\w*|_)|\([^)]*\))\s+)?([a-z_][\w']*)|^let\s+(?:rec\s+)?(?:open\s|([a-z_][\w']*))|^(?:val|external)\s+([a-z_][\w']*)|^exception\s+([A-Z][\w']*)|^module\s+(?:type\s+)?(?:rec\s+)?([A-Z][\w']*)",
    },
    Rules {
        name: "Makefile",
        extensions: &["mk"],
        // A target at the start of a line, with one or two colons, as in `build:` or `deep-clean::`. A
        // colon that goes with `=` makes a variable (`CC := gcc`, `X ::= 1`). Lines that begin with a tab
        // are commands, and `.PHONY`, patterns such as `%.o` and names with `$(...)` give nothing.
        pattern: r"^([A-Za-z_][\w.-]*)[ \t]*::?(?:[^=:]|$)",
    },
    Rules {
        name: "Fortran",
        extensions: &["f90", "f95", "f03", "f08"],
        // Case-insensitive; only known prefixes and type specs may stand before `function`/`subroutine`
        // so `end function foo` never matches. `module procedure` names nothing. `type` needs `::`
        // (with optional attributes) or the name alone, so variables like `type(item) :: first` give nothing.
        pattern: r"(?i)^\s*(?:(?:(?:pure|impure|elemental|recursive|non_recursive|module|integer|real|complex|logical|character|double\s+precision|type\s*\([^)]*\)|class\s*\([^)]*\))(?:\s*\([^)]*\))?\s+)*(?:function|subroutine)\s+([A-Za-z_]\w*)|module\s+(?:procedure\b|([A-Za-z_]\w*))|interface\s+(?:operator|assignment)\s*\(|(?:submodule\s*\([^)]*\)|program|interface)\s+([A-Za-z_]\w*)|type\s+([A-Za-z_]\w*)\s*(?:!.*)?$|type(?:\s*,\s*(?:extends\s*\([^)]*\)|abstract|public|private|bind\s*\([^)]*\)))*\s*::\s*([A-Za-z_]\w*))",
    },
    Rules {
        name: "CMake",
        extensions: &["cmake"],
        // A target or function or macro, with the command in any case and a space allowed before the bracket.
        // The name has to follow the bracket on the same line and end before a space or `)`, so `shop::core`,
        // `${NAME}_extra` and a commented line give nothing. `CMakeLists.txt` is known by its name.
        pattern: r"(?i)^\s*(?:add_library|add_executable|add_custom_target|function|macro)\s*\(\s*([A-Za-z_][\w.+-]*)(?:[ \t)]|$)",
    },
    Rules {
        name: "Verilog",
        extensions: &["v", "vh", "sv", "svh"],
        // Modules, packages, interfaces, programs, classes, `define macros, and functions/tasks.
        // Put `class` before `interface` so `interface class` captures the class name rather than `class`.
        // Between `function`/`task` and the name there may be `automatic`/`static`, a type or a width
        // such as `[7:0]`; the name is the last word before `(` or `;`.
        pattern: r#"^\s*`define\s+([A-Za-z_]\w*)|^\s*(?:(?:virtual|interface)\s+)?class\s+([A-Za-z_]\w*)|^\s*(?:module|macromodule|package|interface|program)\s+(?:(?:automatic|static)\s+)?([A-Za-z_]\w*)|^\s*(?:(?:virtual|static|protected|local)\s+)*(?:function|task)\s+(?:(?:automatic|static)\s+)?(?:[^(;]*?[\s\]:])?([A-Za-z_]\w*)\s*(?:\(|;)"#,
    },
    Rules {
        name: "Groovy/Gradle",
        extensions: &["groovy", "gradle"],
        pattern: r##"^\s*(?:(?:public|protected|private|static|final|abstract)\s+)*(?:class|@?interface|enum|trait)\s+([A-Za-z_]\w*)|^\s*task\s+([A-Za-z_]\w*)\b|^\s*tasks\.register\(\s*['"]([^'"]+)['"]"##,
    },
    Rules {
        name: "Clojure",
        extensions: &["clj", "cljs", "cljc"],
        pattern: r"^\((?:ns|def|defonce|defn-?|defmacro|defmulti|defrecord|deftype|defprotocol)\s+(?:\^(?:\{[^{}]*\}|[^\s{}]+)\s+)*([\w.*+!?<>=/$%&'-]+)",
    },
    Rules { name: "Zig", extensions: &["zig"], pattern: r"^\s*(?:pub\s+)?(?:fn|const|var)\s+([A-Za-z_]\w*)" },
    Rules {
        name: "GraphQL",
        extensions: &["graphql", "gql"],
        pattern: r"^\s*(?:type|interface|input|enum|union|scalar)\s+([A-Za-z_]\w*)\s*(?:\{|implements\b|=|@|#|$)|^\s*fragment\s+([A-Za-z_]\w*)\s+on\b|^\s*(?:query|mutation|subscription)\s+([A-Za-z_]\w*)\s*(?:\(|\{|@|#|$)",
    },
    Rules {
        name: "SQL",
        extensions: &["sql"],
        pattern: r#"(?i)^\s*create\s+(?:unique\s+)?index\s+(?:concurrently(?:\s+on\b|\s*$)|on\b)|^\s*create\s+(?:or\s+replace\s+)?(?:(?:temp(?:orary)?\s+)?table|(?:materialized\s+)?view|function|procedure|type|trigger)\s+(?:if\s+not\s+exists\s+)?["`]?([A-Za-z_][\w.]*)|^\s*create\s+(?:unique\s+)?index(?:\s+concurrently)?\s+(?:if\s+not\s+exists\s+)?["`]?([A-Za-z_][\w.]*)["`]?(?:\s+on\b|\s*$)"#,
    },
    Rules { name: "HTML", extensions: &["html", "htm"], pattern: r#"\bid="([A-Za-z_][\w-]*)""# },
    Rules {
        name: "CSS",
        extensions: &["css", "scss", "less"],
        // Classes and ids; then SCSS `$var` and Less `@var` (only at the start of a line), custom
        // properties `--var`, `@mixin` and `@function`, placeholders `%name`, and `@keyframes`. Using a
        // name is no definition. A Less variable ends in `;` before any `{`, as in `@color:red;` or
        // `@gap : 4px;`, which leaves out `@page:first {`. Or its colon is followed by no letter,
        // as in `@card: {`.
        pattern: r"^\s*([.#][A-Za-z_][\w-]*)(?:[^;]*\{|[^;{]*,\s*$)|^(\$[A-Za-z_][\w-]*)\s*:|^\s*(--[A-Za-z_][\w-]*)\s*:|^\s*@(?:mixin|function)\s+([A-Za-z_][\w-]*)|^\s*(%[A-Za-z_][\w-]*)(?:[^;]*\{|[^;{]*,\s*$)|^\s*@keyframes\s+([A-Za-z_][\w-]*)|^(@[A-Za-z_][\w-]*)(?:\s*:[^{]*;|:(?:[^A-Za-z]|$))",
    },
    Rules { name: "Markdown", extensions: &["md", "mdx"], pattern: r"^#{1,2}\s+(.{2,50})" },
];

/// Methods without a keyword look like calls. Only what follows the closing bracket, perhaps lines
/// later, tells them apart: (language, pattern up to the opening bracket, what must follow).
const METHODS: &[(&str, &str, &str)] = &[
    (
        "JavaScript/TypeScript",
        r"^\s+(?:(?:public|private|protected|static|async|get|set|override)\s+)*\*?(#?[A-Za-z_$][\w$]*)\s*(?:<[^(]*>)?\(",
        r"^\s*(?::[^=;]*)?\{",
    ),
    (
        "Groovy/Gradle",
        r"^\s*(?:@\w+(?:\([^)]*\))?\s+)*(?:(?:public|protected|private|static|final|abstract|synchronized|def)\s+)*(?:<[^(]*>\s*)?(?:def|void|boolean|byte|char|short|int|long|float|double|[A-Z][\w.]*(?:<[^()=]*>)?)(?:\[\])*\s+([A-Za-z_]\w*)\s*\(",
        r"^\s*(?:throws\s[^;{]*)?\{",
    ),
    (
        "Java/Kotlin/C#",
        r"^\s+(?:@\w+(?:\([^)]*\))?\s+)*(?:[a-z]+\s+)*(?:<[^(]*>\s+)?[A-Za-z_][\w.]*(?:<[^()=]*>)?(?:\[[\],]*\])*\??\s+([A-Za-z_]\w*)\s*(?:<[^()]*>)?\(",
        r"^\s*(?:(?:throws|where|default)\s[^;{]*)?(?:\{|;|=>|//|$)",
    ),
];

/// Names that count only directly inside a certain block: (language, first line of the block, pattern).
const MEMBERS: &[(&str, &str, &str)] = &[
    (
        "JavaScript/TypeScript",
        r"^[^/*]*\bclass\b",
        r"^\s+(?:(?:public|private|protected|static|override|readonly)\s+)*(#?[A-Za-z_$][\w$]*)[?!]?\s*(?::.*?)?=\s*(?:async\b\s*)?(?:<[^(]*>\s*)?(?:\(|[\w$]+\s*=>|function\b)",
    ),
    ("Nim", r"^type\s*(?:#.*)?$", r"^\s+([A-Za-z_]\w*)\*?\s*(?:\[[^\]]*\])?\s*(?:\{[^}]*\}\s*)?="),
    (
        "Go",
        r"^(?:const|var|type)\s*\(\s*(?://.*)?$",
        r"^\s+([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)(?:[\s\[=]|$)",
    ),
];

const NOT_NAMES: &[&str] =
    &["if", "for", "while", "switch", "catch", "return", "function", "else", "constructor", "_"];

/// Before a name and a bracket, these mean a call and not a type: `return foo(`, `else if (`.
const NOT_TYPES: &[&str] = &[
    "return", "else", "new", "throw", "await", "yield", "case", "assert", "do", "in", "is", "as", "not",
    "and", "or", "goto", "select", "where", "on", "by", "equals",
];

/// The last part of a name: `bar` for `Foo::bar`, `M.bar`, `.bar`, `#bar` and `bar()`.
pub(crate) fn short(name: &str) -> &str {
    let name = name.trim().trim_end_matches("()");
    name.rsplit(['.', ':', '#', '\\']).find(|s| !s.is_empty()).unwrap_or(name)
}

fn rule_for(path: &Path) -> Option<usize> {
    // A Makefile has no ending, so it is known by its name. `Makefile.txt` is not one.
    if matches!(path.file_name()?.to_str()?, "Makefile" | "makefile" | "GNUmakefile") {
        return RULES.iter().position(|r| r.name == "Makefile");
    }
    // `CMakeLists.txt` has the ending `.txt`, which other files use too, so it is known by its name.
    if path.file_name()?.to_str()? == "CMakeLists.txt" {
        return RULES.iter().position(|r| r.name == "CMake");
    }
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    RULES.iter().position(|r| r.extensions.contains(&ext.as_str()))
}

pub fn language(path: &Path) -> Option<&'static str> {
    rule_for(path).map(|i| RULES[i].name)
}

/// Full Unicode classes make each pattern take megabytes, so these ranges stand in for all letters
/// beyond ASCII.
fn compile(pattern: &str) -> Regex {
    const MORE: &str = r"\x{C0}-\x{1FFF}\x{2C00}-\x{2DFF}\x{3040}-\x{D7FF}";
    let small = pattern
        .replace(r"\w", &format!("[0-9A-Za-z_{MORE}]"))
        .replace("[A-Za-z_", &format!("[A-Za-z_{MORE}"))
        .replace(r"\s", r"[ \t]");
    Regex::new(&small).expect("built-in pattern")
}

struct Compiled {
    line: Regex,
    method: Option<(Regex, Regex)>,
    member: Option<(Regex, Regex)>,
}

fn compiled(i: usize) -> &'static Compiled {
    static ALL: [OnceLock<Compiled>; RULES.len()] = [const { OnceLock::new() }; RULES.len()];
    let pair = |list: &[(&str, &str, &str)]| {
        list.iter().find(|x| x.0 == RULES[i].name).map(|x| (compile(x.1), compile(x.2)))
    };
    ALL[i].get_or_init(|| Compiled {
        line: compile(RULES[i].pattern),
        method: pair(METHODS),
        member: pair(MEMBERS),
    })
}

fn name_in<'a>(re: &Regex, line: &'a str) -> Option<&'a str> {
    re.captures(line)?.iter().skip(1).flatten().next().map(|m| m.as_str().trim())
}

/// What follows the bracket that closes the one opened just before `from` in the first line.
fn after_bracket<'a>(lines: &[&'a str], from: usize) -> Option<&'a str> {
    let mut depth = 1;
    let mut from = from;
    for line in lines.iter().take(60) {
        let bytes = line.as_bytes();
        let mut i = from;
        from = 0;
        while i < bytes.len() {
            match bytes[i] {
                b'(' => depth += 1,
                b')' => depth -= 1,
                b'/' if bytes.get(i + 1) == Some(&b'/') => break,
                // A bracket inside a text does not count.
                q @ (b'"' | b'\'' | b'`') => {
                    i += bytes[i + 1..].iter().position(|b| *b == q).map_or(0, |n| n + 1);
                }
                _ => {}
            }
            i += 1;
            if depth == 0 {
                return Some(&line[i..]);
            }
        }
    }
    None
}

fn method<'a>((start, end): &(Regex, Regex), lines: &[&'a str]) -> Option<&'a str> {
    let c = start.captures(lines[0])?;
    let name = c.get(1)?;
    let before = &lines[0][..name.start()];
    if NOT_NAMES.contains(&name.as_str()) || before.split_whitespace().any(|w| NOT_TYPES.contains(&w)) {
        return None;
    }
    end.is_match(after_bracket(lines, c.get(0)?.end())?).then_some(name.as_str())
}

/// A field can start in column one like a function signature. A line such as
/// `} | Single {` ends one record and opens the next.
fn haskell_field(line: &str, in_record: &mut bool) -> bool {
    let inside = *in_record;
    // Cutting at `--` first would leave a bare `{` at the start of a comment banner.
    static COMMENTS: OnceLock<Regex> = OnceLock::new();
    let comments = COMMENTS.get_or_init(|| compile(r"\{-.*?(?:-\}|$)|--.*"));
    let code = comments.replace_all(line, " ");
    if let Some((head, fields)) = code.rsplit_once('{') {
        let constructor = head.rsplit([' ', '\t', '=', '|']).find(|s| !s.is_empty());
        let opens = constructor.is_none_or(|name| name.starts_with(char::is_uppercase));
        *in_record = opens && !fields.contains('}');
    } else if code.contains('}') {
        *in_record = false;
    }
    inside
}

/// A closing fence must use the opening character at least as many times, with no info string. Backticks with another
/// backtick later in the line are code within a sentence and open nothing.
fn markdown_code(line: &str, fence: &mut Option<(char, usize)>) -> bool {
    let line = line.trim();
    if let Some((marker, width)) = *fence {
        if line.len() >= width && line.chars().all(|c| c == marker) {
            *fence = None;
        }
        return true;
    }
    let Some(marker @ ('`' | '~')) = line.chars().next() else { return false };
    let width = line.chars().take_while(|&c| c == marker).count();
    if width < 3 || marker == '`' && line[width..].contains('`') {
        return false;
    }
    *fence = Some((marker, width));
    true
}

/// A Clojure docstring can show a definition at the start of a line.
fn clojure_string(line: &str, inside: &mut bool) -> bool {
    let started_inside = *inside;
    let mut chars = line.chars();
    while let Some(c) = chars.next() {
        match c {
            '\\' => {
                chars.next();
            }
            '"' => *inside = !*inside,
            ';' if !*inside => break,
            _ => {}
        }
    }
    started_inside
}

pub(crate) fn definitions(path: &Path, text: &str) -> Vec<Definition> {
    let Some(i) = rule_for(path) else { return vec![] };
    let rules = compiled(i);
    let lines: Vec<&str> = text.lines().collect();
    let mut out: Vec<Definition> = vec![];
    // The lines around the current one, going by indentation, and whether each opens a block of members.
    let mut around: Vec<(usize, bool)> = vec![];
    let mut in_record = false;
    let markdown = RULES[i].name == "Markdown";
    let mut fence = None;
    let mut in_string = false;
    for (n, line) in lines.iter().enumerate() {
        if markdown && markdown_code(line, &mut fence) {
            continue;
        }
        if RULES[i].name == "Clojure" && clojure_string(line, &mut in_string) {
            continue;
        }
        if RULES[i].name == "Haskell" && haskell_field(line, &mut in_record) {
            continue;
        }
        if line.len() > 400 || line.trim().is_empty() {
            continue;
        }
        let mut found = name_in(&rules.line, line);
        if let Some((block, member)) = &rules.member {
            let indent = line.len() - line.trim_start().len();
            while around.last().is_some_and(|a| a.0 >= indent) {
                around.pop();
            }
            if found.is_none() && around.last().is_some_and(|a| a.1) {
                found = name_in(member, line);
            }
            around.push((indent, block.is_match(line)));
        }
        let found = found.or_else(|| method(rules.method.as_ref()?, &lines[n..]));
        // Go can name several things in one line; a heading may simply contain a comma.
        for name in found.into_iter().flat_map(|f| f.split(|c| c == ',' && !markdown)).map(str::trim) {
            if !NOT_NAMES.contains(&name) {
                out.push(Definition { name: name.to_string(), line: n as u32 + 1 });
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names(file: &str, text: &str) -> Vec<String> {
        definitions(Path::new(file), text).into_iter().map(|d| d.name).collect()
    }

    #[test]
    fn markdown() {
        let text = "# Shop\n```sh\n# Install\n```\n## Usage";
        assert_eq!(names("a.md", text), ["Shop", "Usage"]);
        assert_eq!(definitions(Path::new("a.md"), text)[1].line, 5);

        let nested = "  ~~~~sh\n# First\n~~~\n# Short\n````\n# Other\n~~~~ text\n# Extra\n~~~~~\n# End";
        assert_eq!(names("a.mdx", nested), ["End"]);
        assert_eq!(names("a.md", "~~\n# Outside\n```\n# Hidden"), ["Outside"]);
        assert_eq!(names("a.md", "````\n```\n# Inside\n````\n# One, two"), ["One, two"]);
        assert_eq!(names("a.md", "# Setup\n```npm ci``` comes first\n# Usage"), ["Setup", "Usage"]);
        assert_eq!(names("a.py", "# Comment\n```\ndef work():\n    pass"), ["work"]);
    }

    #[test]
    fn common_languages() {
        assert_eq!(names("a.rs", "pub(crate) async fn go() {}\nstruct A;\nlet x = 1;"), ["go", "A"]);
        assert_eq!(
            names("a.py", "class A:\n    def b(self): pass\nMAX_AGE = 3\nx = 1"),
            ["A", "b", "MAX_AGE"]
        );
        assert_eq!(
            names(
                "a.ts",
                "export default class A {\n  async run(x: number): void {\n    if (x) {\n  }\nexport const b = 1;"
            ),
            ["A", "run", "b"]
        );
        assert_eq!(names("a.go", "func (s *S) Run() {}\ntype T struct {"), ["Run", "T"]);
        assert_eq!(names("a.c", "static int add(int a, int b)\n{\n  call(a);\n"), ["add"]);
        assert_eq!(names("A.java", "public class A {\n  public static int go(int a) {"), ["A", "go"]);
        for i in 0..RULES.len() {
            compiled(i);
        }
    }

    #[test]
    fn typescript_members() {
        let text = "\
export const enum Color { Red }
export class Panel extends Base<Props> {
  count = (1);
  private onClick = async (e: Event): Promise<void> => {
    total = (a + b);
    later = () => {};
  };
  static pick = <T,>(x: T) => x;
  handler: (e: Event) => void = e => {};
  async load(
    url: string,
    done: () => void = () => {},
  ): Promise<{ ok: boolean }> {
    call(
      url,
    );
    describe(\"a) {\", () => {
    });
    if (
      url
    ) {
    }
  }
  each(cb: (x: number) => void): void {
  }
  /**
   * example(a) { }
   */
  *each2() {
  }
  get size() { return this.#n; }
}
const x = 1;
";
        let want =
            ["Color", "Panel", "count", "onClick", "pick", "handler", "load", "each", "each2", "size", "x"];
        assert_eq!(names("a.ts", text), want);
    }

    #[test]
    fn java_kotlin_and_csharp_methods() {
        let text = "\
class A {
    @Override public String toString() {
    void plain(int a) {
    Map<String, List<X>> wide(
            int a,
            int b) throws IOException {
        return foo(a);
        throw new Foo(a);
        call(a);
        if (a) {
        } else if (b) {
        else if (b) {
        else foo(b);
        String s = foo(a);
        new Thread(a) {
    <T> T[] any(T a) {
    int size();
";
        assert_eq!(names("A.java", text), ["A", "toString", "plain", "wide", "any", "size"]);
        let text = "\
fun <T> pick(a: List<T>): T = a.first()
fun String.shout() = uppercase()
private inline fun <K, V : Any> Map<K, V>.second(f: (a.B) -> C): V? {
@Composable fun Screen(a: a.B) {
fun interface Go {
enum class Kind {
";
        assert_eq!(names("a.kt", text), ["pick", "shout", "second", "Screen", "Go", "Kind"]);
        let text = "class A\n{\n    Task<int> Run<T>(T a)\n    {\n        await Go(a);\n    int Two(int a) => a * 2;\n";
        assert_eq!(names("a.cs", text), ["A", "Run", "Two"]);
    }

    #[test]
    fn words_that_only_look_like_definitions() {
        let text = "\"\"\"The\n    class that holds it, or\n    def of the word\n\"\"\"\nclass A:\n    def größe(self):\n";
        assert_eq!(names("a.py", text), ["A", "größe"]);
        let text = "class A {\n    void Click(\n        object sender,\n        object e)\n    {\n    object field = 1;\n";
        assert_eq!(names("a.cs", text), ["A", "Click"]);
    }

    #[test]
    fn less_common_definitions() {
        let text = "#[derive(Debug)] pub struct A;\nfn r#type() {}\n#[test] fn b() {}";
        assert_eq!(names("a.rs", text), ["A", "type", "b"]);
        let text = "exports.one = 1;\nmodule.exports.two = function () {};\nFoo.prototype.three = f;\nif (x) {}\nexports.four == 4;";
        assert_eq!(names("a.js", text), ["one", "two", "three"]);
        let text = "public @interface Note {\npublic non-sealed class B {\n    private static final Map<String, X> TABLE = f();\n    static final int MAX = 3;";
        assert_eq!(names("A.java", text), ["Note", "B", "TABLE", "MAX"]);
        let text = "const val MAX = 3\nprivate val table = 1\ncompanion object {\n    const val INNER = 1\n    val local = 2\ndata object Empty\nobject Main : App() {";
        assert_eq!(names("a.kt", text), ["MAX", "table", "INNER", "Empty", "Main"]);
        assert_eq!(names("a.go", "var a, b int\nfunc F[T any, U any](x T) {"), ["a", "b", "F"]);
    }

    #[test]
    fn names_in_go_blocks() {
        let text = "\
const (
\tFirst = iota // one
\tSecond

\tA, B = 1, 2
)
var (
\ttable = map[string]int{
\t\t\"x\": 1,
\t}
\tplain int
)
type (
\tPair[T any] struct {
\t\tLeft T
\t}
\tID string
)
import (
\tf \"fmt\"
)
func main() {
\tx = 1
}
";
        let want = ["First", "Second", "A", "B", "table", "plain", "Pair", "ID", "main"];
        assert_eq!(names("a.go", text), want);
    }

    #[test]
    fn shell() {
        let text = r#"
function deploy {
    echo "function quoted {"
}
function build-all
{
    make
}
function cleanup # on exit
{
    :
}
function old() { :; }
plain() { :; }
# function comment {
echo function example
function not a declaration
ordinary {
"#;
        for file in ["run.sh", "run.bash", "run.zsh"] {
            assert_eq!(names(file, text), ["deploy", "build-all", "cleanup", "old", "plain"]);
        }
    }

    #[test]
    fn terraform_definitions() {
        let text = r#"
resource "aws_s3_bucket" "logs" {
  bucket = var.name
}
data "aws_ami" "base" {}
module "network" {}
variable "region" {}
output "bucket_name" {}
# resource "ignored" "comment" {}
locals { value = format("x") }
"#;
        assert_eq!(names("main.tf", text), ["logs", "base", "network", "region", "bucket_name"]);
    }

    #[test]
    fn dart_definitions() {
        let text = r#"
abstract class Shape {}
mixin Loud on Animal {}
enum Color { red, green }
extension Words on String {}
sealed class Base {}
mixin class Shared {}
extension type Id(int value) {}
typedef Compare = int Function(int a, int b);
typedef int OldStyle(int a);
int add(int a, int b) => a + b;
void runBig(
  int value,
) {}
Stream<int> count(int to) async* {
}
Stream<int> countSync(int to) sync* {
}
main() {
// class Comment {}
print("hello");
foo.bar();
if (true) {}
for (;;) {}
switch (x) {}
"#;
        assert_eq!(
            names("a.dart", text),
            [
                "Shape",
                "Loud",
                "Color",
                "Words",
                "Base",
                "Shared",
                "Id",
                "Compare",
                "OldStyle",
                "add",
                "runBig",
                "count",
                "countSync",
                "main"
            ]
        );
    }

    #[test]
    fn haskell() {
        let text = r#"
module Shop.Cart where

data Item = Item { itemName :: String, price :: Int }
newtype Total = Total Int
type Cart = [Item]

class Priced a where
  cost :: a -> Int

total :: Cart -> Total
total = Total . sum . map price
"#;
        assert_eq!(language(Path::new("Cart.hs")), Some("Haskell"));
        assert_eq!(names("Cart.hs", text), ["Item", "Total", "Cart", "Priced", "total"]);

        let banner = r#"
one :: Int
{---------------
  Section
---------------}
two :: Int
three :: Int
"#;
        assert_eq!(names("Banner.hs", banner), ["one", "two", "three"]);
    }

    #[test]
    fn haskell_skips_fields_even_in_the_first_column() {
        let text = r#"
-- data Ignored = Ignored
-- skipped :: Int
data Row = Row {
first :: Int,
-- the closing } is below
second :: Int
} | Single {
only :: Int
}

newtype Label = Label
  {
label :: String
  }

data Packed = Packed { size :: {-# UNPACK #-} !Int }

class Eq a => Keyed a where
  key :: a -> Int

go' :: Row -> Int
go' = first
"#;
        assert_eq!(names("Row.hs", text), ["Row", "Label", "Packed", "Keyed", "go'"]);
    }

    #[test]
    fn julia() {
        let text = r#"
module Shop

abstract type Item end
mutable struct Cart
    items::Vector{Item}
end

function add!(cart::Cart, item)
    push!(cart.items, item)
end

macro priced(x)
    x
end

end
"#;
        assert_eq!(language(Path::new("shop.jl")), Some("Julia"));
        assert_eq!(names("shop.jl", text), ["Shop", "Item", "Cart", "add!", "priced"]);

        let text = "function Base.show(io, x)\n# function hidden()\n  struct Point end\narea(r) = 3r\n  function Mod.go!(x)\n";
        assert_eq!(names("a.jl", text), ["show", "Point", "go!"]);

        let text = "function Base.:+(a, b)\nfunction Base.:(==)(a, b)\n@kwdef struct Opt\nBase.@kwdef mutable struct Config\n@inline function fast(x)\n";
        assert_eq!(names("a.jl", text), ["Opt", "Config", "fast"]);
    }

    #[test]
    fn r_language() {
        let text = r#"#' Add two prices.
add <- function(a, b) {
  round_up <- function(x) ceiling(x)
  round_up(a + b)
}

.hidden = function(x) x
price.total <- \(items) sum(items)
half <-
  function(n) n / 2

"%+%" <- function(a, b) paste0(a, b)
limit <- 99
sapply(1:3, function(i) i)
"#;
        assert_eq!(names("cart.R", text), ["add", ".hidden", "price.total"]);
        assert_eq!(names("cart.r", "go = function() 1\n"), ["go"]);
        assert_eq!(language(Path::new("cart.R")), Some("R"));
    }

    #[test]
    fn perl() {
        let text = r#"package Shop::Cart;
use strict;
use constant MAX => 99;
use constant { SMALL => 1, LARGE => 2 };
use parent 'Shop::Base';
our $VERSION = '1.0';
# sub old { }

sub later;
sub later_too($$);

sub new {
    my ($class, %args) = @_;
    my $check = sub { return 1 };
    return bless { %args }, $class;
}

sub total
{
    my $self = shift;
}

sub half($n) { return $n / 2; }

sub size : lvalue { $_[0]{size} }

sub Shop::Cart::empty { }

package Shop::Item {
}

=head1 SYNOPSIS

    sub example { }

=cut

1;
"#;
        let expected =
            ["Shop::Cart", "MAX", "new", "total", "half", "size", "Shop::Cart::empty", "Shop::Item"];
        assert_eq!(names("Cart.pm", text), expected);
        assert_eq!(names("cart.pl", text), expected);
        assert_eq!(language(Path::new("Cart.pm")), Some("Perl"));
        for (line, want) in [
            ("sub size:lvalue {", Some("size")),
            ("sub total # the sum", Some("total")),
            ("sub long(", Some("long")),
            ("sub long($a,", Some("long")),
            ("sub nested($x = f(1)) {", Some("nested")),
            ("sub open_it(*;$) {", Some("open_it")),
            ("sub open_it(*;$);", None),
            ("package Shop::Cart 1.02;", Some("Shop::Cart")),
            ("sub {", None),
        ] {
            assert_eq!(names("a.pm", line), want.into_iter().collect::<Vec<_>>(), "{line}");
        }
        // The test files of a Perl project are not part of the map.
        assert!(names("cart.t", "sub in_test { }\n").is_empty());
    }

    #[test]
    fn solidity() {
        let text = r#"// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

interface IPrices {
    function price(uint256 id) external view returns (uint256);
}

abstract contract Owned { }

contract Cart is Owned {
    struct Item { uint256 id; }
    enum State { Open, Paid }
    event Paid(address indexed by);
    error TooMany(uint256 count);
    uint256 public constant MAX_ITEMS = 99;

    modifier onlyOpen() { _; }
    constructor() { }
    receive() external payable { }
    function total(uint256 tax) public view returns (uint256) { }
    function $fast() internal { }
}

library Sums { }
function half(uint256 n) pure returns (uint256) { return n / 2; }
/* The contract of a caller:
 * contract with nobody */
"#;
        assert_eq!(
            names("Cart.sol", text),
            [
                "IPrices", "price", "Owned", "Cart", "Item", "State", "Paid", "TooMany", "onlyOpen", "total",
                "$fast", "Sums", "half"
            ]
        );
        assert_eq!(language(Path::new("Cart.sol")), Some("Solidity"));
    }

    #[test]
    fn powershell() {
        let text = r#"# function Old-Name is gone
function Get-Total {
    param([int[]]$Prices)
    function Add-Tax($n) { $n * 1.2 }
}

function script:Write-Receipt([string]$Path) { }
filter Select-Paid { if ($_.Paid) { $_ } }

class Cart {
    [string]$Name
    [int] Count() { return 1 }
}

enum Size { Small; Large }
$functionName = "x"
FUNCTION Global:Loud-Name { }
"#;
        assert_eq!(
            names("Cart.ps1", text),
            ["Get-Total", "Add-Tax", "Write-Receipt", "Select-Paid", "Cart", "Size", "Loud-Name"]
        );
        assert_eq!(names("Cart.psm1", "function Go-Now {}\n"), ["Go-Now"]);
        assert_eq!(language(Path::new("Cart.ps1")), Some("PowerShell"));
    }

    #[test]
    fn groovy_gradle() {
        let groovy = r#"// class Old {}
package shop

@CompileStatic
class Cart {
    static final int MAX = 99
    private List<Item> items = []

    Map<String, Integer> counts(List<Item> items) { [:] }
    void fails() throws Exception { }
    @Override String toString() { 'cart' }

    BigDecimal total(List<Item> items) {
        items.sum { it.price } as BigDecimal
    }

    def add(Item item) {
        if (item) {
            items.add(item)
        }
        return total(items)
    }

    static void main(String[] args) {
        new Cart().add(null)
    }
}

public class Shop {}
abstract class Base<T> {}
static class Inner {}
interface Store { void save(Item item) }
enum Size { SMALL, LARGE }
trait Named { String name }

def half(n) { n / 2 }
def count = 3
println half(4)
"#;
        assert_eq!(
            names("Cart.groovy", groovy),
            [
                "Cart", "counts", "fails", "toString", "total", "add", "main", "Shop", "Base", "Inner",
                "Store", "Size", "Named", "half"
            ]
        );

        let gradle = r#"plugins { id 'java' }
def version = '1.0'
task hello {
    doLast { println 'hi' }
}
tasks.register('report') {
    dependsOn 'test'
}
tasks.register('zip', Zip) { }
implementation project(':core') { }
compileOnly files('a') { }
assert check(x) { }
new Thread(job) { }
if (project.hasProperty('x')) { }
"#;
        assert_eq!(names("build.gradle", gradle), ["hello", "report", "zip"]);
        assert_eq!(language(Path::new("Cart.groovy")), Some("Groovy/Gradle"));
        assert_eq!(language(Path::new("build.gradle")), Some("Groovy/Gradle"));
    }

    #[test]
    fn erlang() {
        let text = r#"
%% total(Old) -> Old.
-module(cart).
-export([total/1, empty/0]).

-define(MAX_ITEMS, 99).
-record(item, {name, price}).
-type cart() :: [#item{}].

-spec total(cart()) -> number().
total([]) ->
    0;
total([Item | Rest]) ->
    Item#item.price + total(Rest).

empty() -> [].

half(N) when N > 1 ->
    Add = fun(A, B) -> A + B end,
    io:format("half~n"),
    Add(N, 0) / 2.
"#;
        assert_eq!(language(Path::new("cart.erl")), Some("Erlang"));
        assert_eq!(language(Path::new("cart.hrl")), Some("Erlang"));
        assert_eq!(names("cart.erl", text), ["MAX_ITEMS", "item", "cart", "total", "total", "empty", "half"]);
    }

    #[test]
    fn fsharp() {
        let text = r#"
// let oldTotal items = 0
module Shop.Cart

open System

type Item = { Name: string; Price: decimal }

[<Struct>]
type Size =
    | Small
    | Large

type Cart(items: Item list) =
    member this.Count = items.Length

exception EmptyCart of string

[<Literal>]
let MaxItems = 99

let private tax = 1.2m

let rec total items =
    let add a b = a + b
    match items with
    | [] -> 0m
    | first :: rest -> add first.Price (total rest)

let inline half (n: decimal) = n / 2m
let inline (>>=) f x = f x
let private (|Cheap|_|) p = None
let mutable count = 0
let (|Cheap|Dear|) price = if price < 10m then Cheap else Dear

module Labels =
    let show item = item.Name
"#;
        assert_eq!(language(Path::new("Cart.fs")), Some("F#"));
        assert_eq!(language(Path::new("Cart.fsi")), Some("F#"));
        assert_eq!(language(Path::new("Cart.fsx")), Some("F#"));
        assert_eq!(
            names("Cart.fs", text),
            [
                "Shop.Cart",
                "Item",
                "Size",
                "Cart",
                "EmptyCart",
                "MaxItems",
                "tax",
                "total",
                "half",
                "count",
                "Labels"
            ]
        );
    }

    #[test]
    fn nim() {
        let text = r#"# proc oldTotal() = discard
import std/strutils

type
  Item* = object
    name*: string
    price: float
  Size = enum
    Small, Large
  Node*[T] = ref object
    next: Node[T]
  Money = distinct int

proc total*(items: seq[Item]): float =
  proc add(a, b: float): float = a + b
  for i in items:
    result = add(result, i.price)

func half(n: float): float = n / 2
method show*(i: Item): string {.base.} = i.name
iterator paid*(items: seq[Item]): Item =
  for i in items: yield i
template twice(body: untyped) =
  body
  body
macro trace*(n: untyped): untyped = n
converter toInt(m: Money): int = int(m)
proc `+`*(a, b: Money): Money = Money(int(a) + int(b))

when isMainModule:
  let Cart = total(@[])
  echo Cart
"#;
        assert_eq!(
            names("cart.nim", text),
            ["Item", "Size", "Node", "Money", "total", "half", "show", "paid", "twice", "trace", "toInt"]
        );
        assert_eq!(names("config.nims", "type Alias = int\nproc go() = discard\n"), ["Alias", "go"]);
        assert_eq!(language(Path::new("cart.nim")), Some("Nim"));
    }

    #[test]
    fn ocaml() {
        let text = r#"(* let old_total items = 0 *)
open Printf

type item = { name : string; price : float }
type 'a tree =
  | Leaf
  | Node of 'a tree * 'a * 'a tree
type ('k, 'v) table = ('k * 'v) list
type _ expr =
  | Int : int -> int expr
type (_, _) eq = Refl : ('a, 'a) eq
type +'a seq = 'a list
type (+'a, -'b) fn = 'a -> 'b

exception Empty_cart of string

let max_items = 99
let () = printf "hello"
let open_file x = x
let open List in 1

let rec is_even n = n = 0 || is_odd (n - 1)
and is_odd n = n <> 0 && is_even (n - 1)

let total' items =
  let add a b = a +. b.price in
  List.fold_left add 0. items

external now : unit -> float = "cart_now"

module Labels = struct
  let show item = item.name
end

module type STORE = sig
  val save : item -> unit
end
"#;
        assert_eq!(
            names("cart.ml", text),
            [
                "item",
                "tree",
                "table",
                "expr",
                "eq",
                "seq",
                "fn",
                "Empty_cart",
                "max_items",
                "open_file",
                "is_even",
                "is_odd",
                "total'",
                "now",
                "Labels",
                "STORE"
            ]
        );
        assert_eq!(
            names("cart.mli", "val total : item list -> float\ntype t\nlet _ = 1\nlet ( +! ) a b = a\n"),
            ["total", "t"]
        );
        assert_eq!(language(Path::new("cart.ml")), Some("OCaml"));
    }

    #[test]
    fn fortran() {
        let text = r#"! module old
module cart_mod
  implicit none
  integer, parameter :: max_items = 99
  type :: item
    real :: price
  end type item
  type, extends(item) :: gift
    character(len=20) :: note
  end type gift
  type(item) :: first
  interface total
    module procedure total_items
  end interface total
contains
  pure real function total_items(items) result(t)
    type(item), intent(in) :: items(:)
    t = sum(items%price)
  end function total_items
  SUBROUTINE Add(x)
    real, intent(in) :: x
    call show(x)
  END SUBROUTINE Add
  real(kind=8) function half(n)
    real(kind=8), intent(in) :: n
    half = n / 2
  end function half
end module cart_mod

program main
  print *, "function of time"
end program main
"#;
        assert_eq!(
            names("cart.f90", text),
            ["cart_mod", "item", "gift", "total", "total_items", "Add", "half", "main"]
        );
        assert_eq!(names("cart.f90", "type size ! short\ninterface operator(+)\ntype is (item)\n"), ["size"]);
        for ext in ["f90", "f95", "f03", "f08"] {
            assert_eq!(language(Path::new(&format!("cart.{ext}"))), Some("Fortran"));
        }
        assert_eq!(names("cart.f08", "module subroutine sync(x)\nend module subroutine sync\n"), ["sync"]);
        assert_eq!(names("cart.f95", "type, abstract, public :: base\nend type base\n"), ["base"]);
        assert_eq!(
            names("cart.f03", "end module cart_mod\nend function half\nend subroutine Add\n"),
            Vec::<String>::new()
        );
    }

    #[test]
    fn clojure() {
        let text = r#"(ns shop.cart
  (:require [clojure.string :as str]))

;; (defn old-total [items])
(def max-items 99)
(def ^:private tax 1.2)

(defn total
  "Adds the prices. Calls (defn ...) nowhere."
  [items]
  (reduce + (map :price items)))

(defn- half [n] (/ n 2))
(defn ^String label [item] (:name item))
(defn empty-cart? [cart] (empty? cart))
(defmacro with-cart [& body] `(do ~@body))
(defmulti price :kind)
(defmethod price :book [_] 9)
(defrecord Item [name price])
(defprotocol Priced
  (cost [this]))

(let [add (fn [a b] (+ a b))]
  (add 1 2))
"#;
        let want = [
            "shop.cart",
            "max-items",
            "tax",
            "total",
            "half",
            "label",
            "empty-cart?",
            "with-cart",
            "price",
            "Item",
            "Priced",
        ];
        let more = r#"(defonce ^:private carts (atom {}))
(deftype Cart [items])
(comment
  (defn try-it [] 1))
"#;
        for file in ["cart.clj", "cart.cljs", "cart.cljc"] {
            assert_eq!(names(file, text), want);
            assert_eq!(names(file, more), ["carts", "Cart"]);
        }
        let text = r#"(def ^:dynamic *cart* nil)
(def ^:private ^String x "a")
(def ^{:doc "A long label"} label "cart") ; "
(defn cart->items [cart] (:items cart))
(defn save! []
  "Example:
(defn not-code [])
  "
  nil)
"#;
        assert_eq!(names("cart.clj", text), ["*cart*", "x", "label", "cart->items", "save!"]);
    }

    #[test]
    fn gleam() {
        let text = r#"
/// pub type Example { Example }
pub type Item {
  Item(name: String, price: Int)
}
pub opaque type Cart {
  Cart(items: List(Item))
}
pub const max_items = 10
pub fn total(cart: Cart) -> Int {
  let Cart(items) = cart
  list.fold(items, 0, fn(sum, item) { sum + item.price })
}
// fn skipped() { 0 }
fn half(x: Int) -> Int { x / 2 }
"#;
        assert_eq!(language(Path::new("cart.gleam")), Some("Gleam"));
        assert_eq!(names("cart.gleam", text), ["Item", "Cart", "max_items", "total", "half"]);

        let text = r#"
type Status {
  Empty
  Full(Int)
}
const limit = 1
pub opaque type Id { Id(Int) }
const question = "What
  type of thing
  is this?"
"#;
        assert_eq!(names("a.gleam", text), ["Status", "limit", "Id", "question"]);
    }

    #[test]
    fn graphql() {
        let text = r#"
# type Commented { id: ID! }
type Order implements Node {
  id: ID!
  type: String
  input : String
}
interface Node { id: ID! }
input OrderInput { id: ID! }
enum State { OPEN }
union Result = Order | Error
scalar DateTime
extend type Query {
  order(id: ID!): Order
  query(id: ID!): Order
}
fragment OrderFields on Order {
  id
}
query GetOrder($id: ID!) {
  order(id: $id) { id }
}
query {
  order(id: "1") { id }
}
mutation CreateOrder($in: OrderInput!) {
  createOrder(input: $in) { id }
}
subscription OnOrder {
  orderAdded { id }
}
"#;
        assert_eq!(language(Path::new("schema.graphql")), Some("GraphQL"));
        assert_eq!(language(Path::new("ops.gql")), Some("GraphQL"));
        assert_eq!(
            names("schema.graphql", text),
            [
                "Order",
                "Node",
                "OrderInput",
                "State",
                "Result",
                "DateTime",
                "OrderFields",
                "GetOrder",
                "CreateOrder",
                "OnOrder",
            ]
        );
        assert_eq!(names("ops.gql", "query GetOrder($id: ID!) {\n  id\n}\n"), ["GetOrder"]);
    }

    #[test]
    fn scss_variables_mixins_and_animations() {
        let text = r#"
$gap: 4px;

:root {
  --main-color: red;
}

@mixin card($padding) {
  padding: $padding;
}

@function double($n) {
  @return $n * 2;
}

%box {
  margin: 0;
}

@keyframes fade {
  from { opacity: 0 }
}

.cart {
  $inner: 2px;
  color: var(--main-color);
  animation: fade 1s;
  @extend %box;
  @include card($gap);
}
"#;
        assert_eq!(
            names("style.scss", text),
            ["$gap", "--main-color", "card", "double", "%box", "fade", ".cart"]
        );
        assert_eq!(names("style.less", "@gap: 4px;\n.x {\n  @v: 1px;\n}"), ["@gap", ".x"]);
    }

    #[test]
    fn less_variables() {
        let text = r#"
// @old: 1px;
@import (reference) "base.less";
@gap: 4px;
@main-color: red;
@card: {
  border: 0;
};

@media (min-width: 40em) { }
@page :first { margin: 0; }
@page:first { margin: 0; }
@plugin "plugin";
@font-face {
  font-family: x;
}

.round(@size) {
  border-radius: @size;
}

@keyframes fade {
  from { opacity: 0 }
}

.cart {
  @inner: 2px;
  color: @main-color;
  .round(@gap);
  @card();
}
"#;
        assert_eq!(names("style.less", text), ["@gap", "@main-color", "@card", ".round", "fade", ".cart"]);
        assert_eq!(
            names(
                "style.less",
                "@color:red;\n@link:darken(@c, 10%);\n@gap : 4px;\n@page:first {\n  margin: 0;\n}"
            ),
            ["@color", "@link", "@gap"]
        );
        assert_eq!(names("style.css", "@gap: 4px;\n.x { color: red }"), ["@gap", ".x"]);
    }

    #[test]
    fn makefile() {
        let text = "\
.PHONY: all test
# old: x
CC := gcc
FLAGS = -O2
X ::= 1

all: build test

build: main.o
\t$(CC) -o app main.o
\techo a: b

test:
\t./run

%.o: %.c
\t$(CC) -c $<

$(OUT): build
deep-clean:: test
";
        let found = ["all", "build", "test", "deep-clean"];
        assert_eq!(names("Makefile", text), found);
        assert_eq!(names("rules.mk", text), found);
        assert_eq!(names("makefile", text), found);
        assert_eq!(names("src/GNUmakefile", text), found);
        assert_eq!(language(Path::new("Makefile")), Some("Makefile"));
        assert_eq!(language(Path::new("GNUmakefile")), Some("Makefile"));
        assert_eq!(language(Path::new("rules.mk")), Some("Makefile"));
        assert_eq!(language(Path::new("Makefile.txt")), None);
        assert_eq!(language(Path::new("MAKEFILE")), None);
        assert!(names("Makefile.txt", text).is_empty());
    }

    #[test]
    fn cmake() {
        let text = "\
cmake_minimum_required(VERSION 3.20)
project(shop LANGUAGES CXX)
# add_library(old old.cpp)
set(SOURCES cart.cpp store.cpp)
add_library(shop-core STATIC ${SOURCES})
add_library(shop::core ALIAS shop-core)
add_library(c++shop.core shop.cpp)
ADD_EXECUTABLE(shop main.cpp)
add_library(${NAME}_extra extra.cpp)
target_link_libraries(shop PRIVATE shop-core)
if(BUILD_DOCS)
  add_custom_target(docs COMMAND doxygen)
endif()
function(add_shop_test name)
  add_test(NAME ${name} COMMAND shop_tests)
endfunction()
macro (print_all)
endmacro()
";
        let found = ["shop-core", "c++shop.core", "shop", "docs", "add_shop_test", "print_all"];
        assert_eq!(names("CMakeLists.txt", text), found);
        assert_eq!(names("shop.cmake", text), found);
        assert!(names("notes.txt", text).is_empty());
    }

    #[test]
    fn protobuf() {
        let text = r#"
syntax = "proto3";
package shop.v1;

// message Commented {}
message Order {
  string id = 1;
  enum State { OPEN = 0; }
}

message NextLine
{
  string note = 1;
}

service Shop {
  // rpc Commented (Order) returns (Order);
  rpc Buy (Order) returns (Order);
  rpc Watch(stream Order) returns (stream Order) {}
}
"#;
        assert_eq!(language(Path::new("shop.proto")), Some("Protocol Buffers"));
        assert_eq!(names("shop.proto", text), ["Order", "State", "NextLine", "Shop", "Buy", "Watch"]);
    }

    #[test]
    fn other_forms() {
        let text =
            "pub extern \"C\" fn a() {}\npub const unsafe extern fn b() {}\nextern \"C\" {\n    fn c();\n}";
        assert_eq!(names("a.rs", text), ["a", "b", "c"]);
        let text =
            "int Foo::bar(int a) {\nFoo::Foo(int a)\nFoo::~Foo() {\nint one() { return 1; }\nstd::sort(a);";
        assert_eq!(names("a.cpp", text), ["Foo::bar", "Foo::Foo", "Foo::~Foo", "one"]);
        let text = "function M.foo(a)\nfunction M:go()\nM.set = function(a)\nlocal x = 1";
        assert_eq!(names("a.lua", text), ["M.foo", "M:go", "M.set"]);
        assert_eq!(names("a.css", ".a,\n.b:hover {\n  margin: .5em;\n}\n#c { top: 0; }"), [".a", ".b", "#c"]);
        assert_eq!(names("a.rb", "class A::B < C\ndef self.ok?\ndef save!"), ["A::B", "ok?", "save!"]);
        let parts = ["M.foo", "Foo::foo", ".foo", "User#foo", "foo()", "foo"].map(short);
        assert_eq!(parts, ["foo"; 6]);
    }

    #[test]
    fn crystal() {
        let text = r#"require "json"

# class Old
module Shop
  VERSION = "0.1.0"

  annotation Priced
  end

  alias Price = Int32 | Float64

  record Item, name : String, price : Price

  enum Size
    Small
    Large
  end

  abstract class Base
    abstract def total : Price
  end

  class Cart(T) < Base
    getter items = [] of Item
    property? open = true

    def initialize(@name : String)
    end

    def total : Price
      items.sum(&.price)
    end

    def empty?
      items.empty?
    end

    def self.parse(text : String) : Cart
      record = text.lines
      klass = record.class
    end

    private def reset!
    end

    def +(other)
    end
  end

  private struct Point
  end

  macro define(name)
  end
end

class Shop::Error < Exception
end

lib LibC
  fun getpid : Int32
end
"#;
        let expected = [
            "Shop",
            "Priced",
            "Price",
            "Item",
            "Size",
            "Base",
            "total",
            "Cart",
            "initialize",
            "total",
            "empty?",
            "parse",
            "reset!",
            "Point",
            "define",
            "Shop::Error",
            "LibC",
        ];
        assert_eq!(names("cart.cr", text), expected);
        assert_eq!(language(Path::new("cart.cr")), Some("Crystal"));
        for (line, want) in [
            ("private macro define(name)", Some("define")),
            ("def String.build(capacity = 64)", Some("build")),
            ("def name=(@name)", Some("name")),
            ("def each(&block)", Some("each")),
            ("def self.[](index)", None),
            ("def ==(other)", None),
        ] {
            assert_eq!(names("a.cr", line), want.into_iter().collect::<Vec<_>>(), "{line}");
        }
    }

    #[test]
    fn elixir() {
        let text = r#"
defprotocol Shop.Priced do
  def price(item)
end

defimpl Shop.Priced, for: Shop.Item do
  def price(item), do: item.price
end

defmodule Shop.Cart do
  defguard is_amount(n) when is_integer(n) and n > 0
  defguardp is_small(n) when n < 10

  defmacrop twice(n), do: quote(do: unquote(n) * 2)

  defdelegate count(list), to: Enum

  defstruct items: []

  default = 1
  define(x)
end
"#;
        assert_eq!(language(Path::new("cart.ex")), Some("Elixir"));
        assert_eq!(language(Path::new("test.exs")), Some("Elixir"));
        assert_eq!(
            names("cart.ex", text),
            ["Shop.Priced", "price", "price", "Shop.Cart", "is_amount", "is_small", "twice", "count",]
        );
    }

    #[test]
    fn kotlin_typealiases_and_extension_properties() {
        let text = "\
typealias Handler = (Int) -> Unit
internal typealias Names<T> = List<T>
val String.big: Boolean get() = length > 9
val <T> List<T>.second: T get() = this[1]
val List<Int>.sum2: Int get() = 1
val <K, V : Any> Map<K, V>.firstVal: V? get() = values.firstOrNull()
val String?.blank: Boolean get() = isNullOrBlank()
var String.tag: String
val table = 1
val x: Foo.Bar = 1
val y = foo.bar
val z by delegates.value
class Box {
    val inside = 1
}
fun f() {
    val local = 2
}
";
        assert_eq!(
            names("a.kt", text),
            [
                "Handler", "Names", "big", "second", "sum2", "firstVal", "blank", "tag", "table", "x", "y",
                "z", "Box", "f",
            ]
        );
    }

    #[test]
    fn sql() {
        let text = "\
CREATE TEMP TABLE carts (id int);
CREATE TEMPORARY TABLE sessions (id int);
CREATE MATERIALIZED VIEW totals AS SELECT 1;
CREATE UNIQUE INDEX by_mail ON users (mail);
CREATE TRIGGER stamp BEFORE UPDATE ON orders
CREATE INDEX CONCURRENTLY by_day ON orders (day);
CREATE INDEX CONCURRENTLY IF NOT EXISTS by_week ON orders (week);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS by_month ON orders (month);
CREATE INDEX IF NOT EXISTS by_year ON orders (year);
CREATE INDEX by_day
    ON orders (day);
CREATE INDEX ON orders (day);
CREATE UNIQUE INDEX ON users (mail);
CREATE INDEX CONCURRENTLY ON orders (day);
CREATE INDEX \"on\" ON orders (day);
CREATE INDEX on_call ON orders (id);
create temp table lower_carts (id int);
CREATE OR REPLACE FUNCTION total()
CREATE TABLE shop.orders (id int);
CREATE TABLE \"quoted\" (id int);
CREATE TABLE `ticked` (id int);
CREATE VIEW active_users AS SELECT 1;
CREATE PROCEDURE rebuild()
CREATE TYPE status AS ENUM ('open');
";
        assert_eq!(
            names("a.sql", text),
            [
                "carts",
                "sessions",
                "totals",
                "by_mail",
                "stamp",
                "by_day",
                "by_week",
                "by_month",
                "by_year",
                "by_day",
                "on",
                "on_call",
                "lower_carts",
                "total",
                "shop.orders",
                "quoted",
                "ticked",
                "active_users",
                "rebuild",
                "status",
            ]
        );
    }

    #[test]
    fn objective_c() {
        let text = r#"#import <Foundation/Foundation.h>
// @interface Old : NSObject
@class Store;
@protocol Named;
#define MAX 99

typedef NS_ENUM(NSInteger, CartSize) {
    CartSizeSmall,
    CartSizeLarge,
};

@protocol Priced <NSObject>
- (double)price;
@end

@interface Cart : NSObject <Priced>
@property (nonatomic) int count;
@end

@implementation Cart
- (void)addItem:(Item *)item at:(NSUInteger)index {
    [self.items addObject:item];
    int x = a
        - (b) c;
}

+ (instancetype)empty {
    return [[Cart alloc] init];
}
@end

static double half(double n) {
    return n / 2;
}
"#;
        let want = ["MAX", "CartSize", "Priced", "price", "Cart", "Cart", "addItem", "empty", "half"];
        assert_eq!(names("Cart.m", text), want);
        assert_eq!(names("Cart.h", text), want);

        let extra = r#"
@protocol ForwardOnly;
@protocol First, Second;
@protocol Bare
@end
typedef NS_OPTIONS(NSUInteger, CartFlags) {
    CartFlagsNone = 0,
};
@interface Cart (Formatting)
-(NSArray<Item *> *)items;
- (void (^)(BOOL ok))onDone;
@end
@implementation Cart (Formatting)
- (void)reset {
    int y = a
        + (b) c;
}
@end
/* @interface Commented : NSObject */
"#;
        assert_eq!(
            names("Cart+Formatting.mm", extra),
            ["Bare", "CartFlags", "Cart", "items", "onDone", "Cart", "reset"]
        );
    }

    #[test]
    fn verilog() {
        let text = r#"`define WIDTH 8
// module old_cart;
package shop_pkg;
  typedef enum logic { IDLE, BUSY } state_t;
endpackage

module cart #(
  parameter int SIZE = 4
) (
  input  logic clk,
  output logic [7:0] total
);
  store u_store (.clk(clk));

  function automatic [7:0] half(input [7:0] n);
    half = n / 2;
  endfunction

  task reset;
    total <= 0;
  endtask : reset
endmodule : cart

interface bus_if(input logic clk);
endinterface

virtual class Item;
  virtual function int price();
    return 1;
  endfunction
endclass
"#;
        assert_eq!(
            names("cart.sv", text),
            ["WIDTH", "shop_pkg", "cart", "half", "reset", "bus_if", "Item", "price"]
        );
        for ext in ["v", "vh", "sv", "svh"] {
            assert_eq!(language(Path::new(&format!("cart.{ext}"))), Some("Verilog"));
        }
        let extra = r#"
module top(input logic clk);
  virtual interface bus_if vif;
  localparam int N = 1;
  logic [7:0] bus;
  function void show(int x);
  endfunction
  function [7:0] read;
  endfunction
  task automatic run(input logic clk);
  endtask
  extern function void skipped();
endmodule
interface class Bus;
endclass
/* module commented; */
"#;
        assert_eq!(names("top.v", extra), ["top", "show", "read", "run", "Bus"]);
    }
}
