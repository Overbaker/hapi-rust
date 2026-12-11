use super::*;
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    env, fs,
    io::Read,
    sync::{Arc, LazyLock},
};
fn home() -> PathBuf {
    env::home_dir().unwrap_or_else(|| PathBuf::from("/"))
}
fn configured(k: &str, fallback: PathBuf) -> PathBuf {
    env::var_os(k)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or(fallback)
}
fn skill_home() -> PathBuf {
    env::var_os("HOME")
        .or_else(|| env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .unwrap_or_else(home)
}
fn command_config(key: &str, fallback: PathBuf) -> PathBuf {
    env::var_os(key).map(PathBuf::from).unwrap_or(fallback)
}
fn config(f: &str) -> PathBuf {
    let default = skill_home().join(format!(".{f}"));
    match f {
        "claude" => configured("CLAUDE_CONFIG_DIR", default),
        "codex" => configured("CODEX_HOME", default),
        "grok" => configured("GROK_HOME", default),
        "dsh" => configured("DSH_HOME", default),
        "agy" => skill_home().join(".gemini/config"),
        _ => default,
    }
}
fn projects(root: &Path) -> Vec<PathBuf> {
    let Ok(absolute) = std::path::absolute(root) else {
        return vec![];
    };
    let root = normalize(&absolute);
    let mut dirs = vec![];
    for p in root.ancestors() {
        dirs.push(p.to_owned());
        if p.join(".git").exists() {
            return dirs;
        }
    }
    vec![root]
}

fn install_time(stamp: &str) -> Option<i64> {
    let (date, clock) = stamp.split_once(['T', 't']).unwrap_or((stamp, "00:00:00"));
    let mut date = date.split('-');
    let year: i64 = date.next()?.parse().ok()?;
    let month: usize = date.next()?.parse().ok()?;
    let day: i64 = date.next()?.parse().ok()?;
    if date.next().is_some() || !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let clock = clock.trim_end_matches(['Z', 'z']);
    let offset = clock.find(['+', '-']);
    let (clock, zone) = clock.split_at(offset.unwrap_or(clock.len()));
    let zone_minutes = if zone.is_empty() {
        0
    } else {
        let digits = zone[1..].replace(':', "");
        if digits.len() != 4 {
            return None;
        }
        let hours: i64 = digits.get(..2)?.parse().ok()?;
        let minutes: i64 = digits.get(2..)?.parse().ok()?;
        if hours > 23 || minutes > 59 {
            return None;
        }
        (hours * 60 + minutes) * if zone.starts_with('-') { -1 } else { 1 }
    };
    let mut clock = clock.split(':');
    let hour: i64 = clock.next()?.parse().ok()?;
    let minute: i64 = clock.next()?.parse().ok()?;
    let seconds = clock.next().unwrap_or("0");
    let (second, fraction) = seconds.split_once('.').unwrap_or((seconds, ""));
    let second: i64 = second.parse().ok()?;
    if !(0..=9999).contains(&year)
        || !(0..=24).contains(&hour)
        || (hour == 24 && (minute != 0 || second != 0 || fraction.bytes().any(|b| b != b'0')))
        || !(0..=59).contains(&minute)
        || !(0..=59).contains(&second)
        || clock.next().is_some()
        || !fraction.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let millis = fraction
        .bytes()
        .chain(std::iter::repeat(b'0'))
        .take(3)
        .fold(0_i64, |n, b| n * 10 + i64::from(b - b'0'));
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let prev = year - 1;
    let days = 365 * prev + prev.div_euclid(4) - prev.div_euclid(100)
        + prev.div_euclid(400)
        + [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334][month - 1]
        + i64::from(leap && month > 2)
        + day
        - 719163;
    Some((((days * 24 + hour) * 60 + minute - zone_minutes) * 60 + second) * 1000 + millis)
}

fn plugins(config_dir: &Path, skills: bool) -> Vec<(String, PathBuf)> {
    let data = fs::read(config_dir.join("plugins/installed_plugins.json"))
        .ok()
        .and_then(|b| crate::jsjson::parse::<Value>(&b).ok())
        .unwrap_or_default();
    data["plugins"]
        .as_object()
        .into_iter()
        .flatten()
        .filter_map(|(name, installs)| {
            let installs = installs.as_array()?;
            let time = |install: &Value| {
                install["lastUpdated"]
                    .as_str()
                    .and_then(install_time)
                    .or_else(|| {
                        skills
                            .then(|| install["installedAt"].as_str().and_then(install_time))
                            .flatten()
                    })
            };
            let mut latest = installs.first()?;
            for candidate in &installs[1..] {
                let (a, b) = (time(candidate), time(latest));
                let newer = if skills {
                    a.unwrap_or(0) > b.unwrap_or(0)
                } else {
                    a.zip(b).is_some_and(|(a, b)| a > b)
                };
                if newer {
                    latest = candidate;
                }
            }
            let path = latest["installPath"].as_str().filter(|p| !p.is_empty())?;
            let name = name
                .rsplit_once('@')
                .filter(|(p, _)| !p.is_empty())
                .map(|(p, _)| p)
                .unwrap_or(name);
            Some((name.into(), PathBuf::from(path)))
        })
        .collect()
}

fn js_trim(s: &str) -> &str {
    s.trim_matches(|c: char| c == '\u{feff}' || (c != '\u{85}' && c.is_whitespace()))
}

fn yaml_fields(head: &str, mut clone_budget: usize) -> Option<Value> {
    use yaml_rust2::parser::{Event, MarkedEventReceiver, Parser};
    use yaml_rust2::scanner::TScalarStyle;
    let mut parser = Parser::new_from_str(head);
    let mut loader = yaml_rust2::YamlLoader::default();
    let mut parents = Vec::new();
    let mut anchors = BTreeMap::new();
    loop {
        let (mut event, mark) = parser.next_token().ok()?;
        let completed = match &mut event {
            Event::Scalar(value, style, anchor, tag) => {
                if *style == TScalarStyle::Plain
                    && tag.is_none()
                    && matches!(value.as_str(), "NULL" | "Null")
                {
                    value.make_ascii_lowercase();
                }
                Some((*anchor, value.len() + 64))
            }
            Event::MappingStart(anchor, _) | Event::SequenceStart(anchor, _) => {
                if parents.len() >= 64 {
                    return None;
                }
                parents.push((*anchor, 64usize));
                None
            }
            Event::MappingEnd | Event::SequenceEnd => Some(parents.pop()?),
            Event::Alias(anchor) => {
                let weight = *anchors.get(anchor)?;
                clone_budget = clone_budget.checked_sub(weight)?;
                Some((0, weight))
            }
            Event::DocumentEnd => {
                loader.on_event(event, mark);
                loader.documents().first()?;
                continue;
            }
            Event::DocumentStart if !loader.documents().is_empty() => return None,
            Event::StreamEnd => break,
            _ => None,
        };
        if let Some((anchor, weight)) = completed {
            if anchor != 0 {
                clone_budget = clone_budget.checked_sub(weight)?;
                anchors.insert(anchor, weight);
            }
            if let Some((_, parent)) = parents.last_mut() {
                *parent = parent.saturating_add(weight);
            }
        }
        loader.on_event(event, mark);
    }
    let mut fields = json!({});
    if let Some(doc) = loader.documents().first() {
        for k in ["name", "description"] {
            if let Some(value) = doc[k].as_str() {
                fields[k] = json!(value)
            }
        }
    }
    Some(fields)
}

fn frontmatter(s: &str) -> (Value, String) {
    let fallback = || (Value::Null, js_trim(s).to_owned());
    let Some(rest) = s
        .strip_prefix("---\n")
        .or_else(|| s.strip_prefix("---\r\n"))
    else {
        return fallback();
    };
    if let Some(offset) = rest.find("\n---") {
        let head = rest[..offset].strip_suffix('\r').unwrap_or(&rest[..offset]);
        let Some(fields) = yaml_fields(head, 1024 * 1024) else {
            return fallback();
        };
        return (fields, js_trim(&rest[offset + 4..]).to_owned());
    }
    fallback()
}
fn dir_entries(dir: &Path) -> Vec<fs::DirEntry> {
    let mut entries: Vec<_> = fs::read_dir(dir).into_iter().flatten().flatten().collect();
    entries.sort_by_key(|e| e.file_name());
    entries
}
fn scan_commands(
    dir: &Path,
    prefix: &str,
    source: &str,
    plugin: Option<&str>,
    out: &mut Vec<Value>,
) {
    let mut open = fs::OpenOptions::new();
    open.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        open.custom_flags(nix::libc::O_NOFOLLOW | nix::libc::O_NONBLOCK);
    }
    for entry in dir_entries(dir) {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') || name.contains(':') {
            continue;
        }
        let Ok(t) = entry.file_type() else { continue };
        if t.is_dir() {
            scan_commands(
                &entry.path(),
                &format!("{prefix}{name}:"),
                source,
                plugin,
                out,
            );
            continue;
        }
        let Some(stem) = name.strip_suffix(".md") else {
            continue;
        };
        #[cfg(not(unix))]
        if !t.is_file() {
            continue;
        }
        let Ok(mut file) = open.open(entry.path()) else {
            continue;
        };
        let Ok(metadata) = file.metadata() else {
            continue;
        };
        if !metadata.is_file() {
            continue;
        }
        let mut v = json!({"name":format!("{prefix}{stem}"),"description":plugin.map(|p|format!("{p} command")).unwrap_or_else(||"Custom command".into()),"source":source});
        if let Some(p) = plugin {
            v["pluginName"] = json!(p)
        }
        let mut content = Vec::new();
        if file.read_to_end(&mut content).is_ok() {
            let (fields, body) = frontmatter(&String::from_utf8_lossy(&content));
            v["content"] = json!(body);
            if let Some(d) = fields.get("description") {
                v["description"] = d.clone()
            }
        }
        out.push(v)
    }
}
fn sorted_commands(dir: &Path, source: &str, plugin: Option<&str>) -> Vec<Value> {
    let mut out = vec![];
    scan_commands(
        dir,
        &plugin.map(|p| format!("{p}:")).unwrap_or_default(),
        source,
        plugin,
        &mut out,
    );
    out.sort_by(|a, b| compare_names(field(a, "name"), field(b, "name")));
    out
}
static BUILTINS: LazyLock<BTreeMap<String, Vec<Value>>> = LazyLock::new(|| {
    let mut builtins = BTreeMap::new();
    builtins.insert("claude".into(), vec![
        json!({"name": "clear", "description": "Clear conversation history and free up context", "source": "builtin"}),
        json!({"name": "compact", "description": "Clear conversation history but keep a summary in context", "source": "builtin"}),
        json!({"name": "context", "description": "Visualize current context usage as a colored grid", "source": "builtin"}),
        json!({"name": "cost", "description": "Show the total cost and duration of the current session", "source": "builtin"}),
        json!({"name": "doctor", "description": "Diagnose and verify your Claude Code installation and settings", "source": "builtin"}),
        json!({"name": "plan", "description": "View or open the current session plan", "source": "builtin"}),
        json!({"name": "stats", "description": "Show your Claude Code usage statistics and activity", "source": "builtin"}),
        json!({"name": "status", "description": "Show Claude Code status including version, model, account, and API connectivity", "source": "builtin"}),
    ]);
    builtins.insert("codex".into(), vec![
        json!({"name": "agent", "description": "Toggle proactive Codex multi-agent delegation", "source": "builtin"}),
        json!({"name": "clear", "description": "Clear current Codex thread context", "source": "builtin"}),
        json!({"name": "compact", "description": "Compact current Codex thread context", "source": "builtin"}),
        json!({"name": "goal", "description": "Set, view, pause, resume, or clear a persistent Codex goal", "source": "builtin"}),
        json!({"name": "help", "description": "Show supported HAPI Codex slash commands", "source": "builtin"}),
        json!({"name": "plan", "description": "Enable plan mode; use /plan off to return to default", "source": "builtin"}),
        json!({"name": "default", "description": "Return Codex collaboration mode to default", "source": "builtin"}),
        json!({"name": "execute", "description": "Return Codex collaboration mode to default", "source": "builtin"}),
        json!({"name": "status", "description": "Show current Codex session config", "source": "builtin"}),
        json!({"name": "model", "description": "Show or set Codex model, e.g. /model gpt-5.5", "source": "builtin"}),
        json!({"name": "reasoning", "description": "Show or set reasoning effort", "source": "builtin"}),
        json!({"name": "effort", "description": "Alias for /reasoning", "source": "builtin"}),
        json!({"name": "personality", "description": "Show or set response style: friendly, pragmatic, or none", "source": "builtin"}),
        json!({"name": "permissions", "description": "Show or set permission mode", "source": "builtin"}),
        json!({"name": "permission", "description": "Alias for /permissions", "source": "builtin"}),
    ]);
    builtins.insert("gemini".into(), vec![
        json!({"name": "about", "description": "Show version info", "source": "builtin"}),
        json!({"name": "clear", "description": "Clear the screen and conversation history", "source": "builtin"}),
        json!({"name": "compress", "description": "Compress the context by replacing it with a summary", "source": "builtin"}),
        json!({"name": "stats", "description": "Check session stats", "source": "builtin"}),
    ]);
    builtins.insert("grok".into(), vec![
        json!({"name": "compact", "description": "Compress conversation history to save context", "source": "builtin"}),
        json!({"name": "context", "description": "Show context window usage and session stats", "source": "builtin"}),
        json!({"name": "session-info", "description": "Show Grok session model, turns, and context usage", "source": "builtin"}),
        json!({"name": "goal", "description": "Set, manage, or inspect an autonomous goal", "source": "builtin"}),
        json!({"name": "always-approve", "description": "Toggle automatic tool approval", "source": "builtin"}),
        json!({"name": "auto", "description": "Let Grok classify safe tool calls for automatic approval", "source": "builtin"}),
    ]);
    builtins.insert("opencode".into(), vec![
        json!({"name": "help", "description": "Show supported HAPI OpenCode slash commands", "source": "builtin"}),
        json!({"name": "status", "description": "Show current OpenCode session config", "source": "builtin"}),
        json!({"name": "plan", "description": "Enable plan mode; use /plan off to return to default", "source": "builtin"}),
        json!({"name": "default", "description": "Return OpenCode permission mode to default", "source": "builtin"}),
        json!({"name": "init", "description": "Generate or refresh AGENTS.md for this project", "source": "builtin"}),
    ]);
    builtins.insert("cursor".into(), vec![
        json!({"name": "compress", "description": "Compress conversation context to free window space (pass-through to Cursor agent)", "source": "builtin"}),
    ]);
    builtins.insert("copilot".into(), vec![
        json!({"name": "help", "description": "Show supported Copilot slash commands", "source": "builtin"}),
        json!({"name": "status", "description": "Show current Copilot session config", "source": "builtin"}),
        json!({"name": "plan", "description": "Start plan mode for structured implementation planning", "source": "builtin"}),
        json!({"name": "autopilot", "description": "Start autopilot mode for autonomous multi-step work", "source": "builtin"}),
        json!({"name": "fleet", "description": "Run parallel subagents for a task (combine with Interactive/Plan/Autopilot)", "source": "builtin"}),
        json!({"name": "tasks", "description": "List or manage fleet tasks", "source": "builtin"}),
        json!({"name": "subagents", "description": "Manage Copilot subagents", "source": "builtin"}),
        json!({"name": "agents", "description": "Alias for /subagents", "source": "builtin"}),
        json!({"name": "delegate", "description": "Delegate work to a subagent", "source": "builtin"}),
        json!({"name": "agent", "description": "Select or configure a custom agent", "source": "builtin"}),
        json!({"name": "rubber-duck", "description": "Consult the rubber-duck agent for a second opinion on plans, code, and tests", "source": "builtin"}),
        json!({"name": "security-review", "description": "Run a focused security review of active local code changes", "source": "builtin"}),
        json!({"name": "research", "description": "Run a deep research investigation across the codebase and web", "source": "builtin"}),
        json!({"name": "review", "description": "Run the code-review agent on current changes", "source": "builtin"}),
        json!({"name": "skills", "description": "List, inspect, add, or remove Copilot skills", "source": "builtin"}),
        json!({"name": "context", "description": "Show current context usage", "source": "builtin"}),
        json!({"name": "model", "description": "Show or switch the active model", "source": "builtin"}),
        json!({"name": "permissions", "description": "Show or set permission mode", "source": "builtin"}),
        json!({"name": "permission", "description": "Alias for /permissions", "source": "builtin"}),
        json!({"name": "usage", "description": "Show session usage metrics", "source": "builtin"}),
    ]);
    builtins.insert("kimi".into(), vec![]);
    builtins.insert("agy".into(), vec![
        json!({"name": "goal", "description": "Run until the specified goal is completely finished.", "source": "builtin"}),
        json!({"name": "compact", "description": "Compact the conversation now (summarize history to free up the context window).", "source": "builtin"}),
        json!({"name": "schedule", "description": "Run an instruction on a recurring schedule or as a one-time timer.", "source": "builtin"}),
        json!({"name": "browser", "description": "Invoke a browser agent for web tasks.", "source": "builtin"}),
        json!({"name": "plan", "description": "Plan carefully before executing a task.", "source": "builtin"}),
        json!({"name": "grill-me", "description": "Interview me to align on a plan.", "source": "builtin"}),
        json!({"name": "teamwork", "description": "Invoke a team of agents to autonomously tackle large projects.", "source": "builtin"}),
        json!({"name": "learn", "description": "Reflect on recent successes or corrections to capture reusable skills or rules.", "source": "builtin"}),
        json!({"name": "boost", "description": "Invoke the Boost multi-agent orchestrator for complex tasks.", "source": "builtin"}),
        json!({"name": "swarm", "description": "(Preview & Quota Heavy) Run a swarm: several agents working in parallel on one task, each in its own conversation, collaborating through a shared message board.", "source": "builtin"}),
    ]);
    builtins.insert("pi".into(), vec![
        json!({"name": "help", "description": "Show supported HAPI Pi slash commands", "source": "builtin"}),
        json!({"name": "compact", "description": "Compress conversation history to save context (optional custom instructions)", "source": "builtin"}),
        json!({"name": "session", "description": "Show Pi session stats (tokens, cost, context usage)", "source": "builtin"}),
        json!({"name": "model", "description": "Show or switch the Pi model, e.g. /model gpt-5.2", "source": "builtin"}),
    ]);
    builtins
});
fn commands(f: &str, root: &Path) -> Vec<Value> {
    let mut out = BUILTINS.get(f).unwrap_or(&BUILTINS["claude"]).clone();
    let (global, local) = match f {
        "claude" => (
            command_config("CLAUDE_CONFIG_DIR", home().join(".claude")).join("commands"),
            ".claude/commands",
        ),
        "codex" => (
            command_config("CODEX_HOME", home().join(".codex")).join("prompts"),
            ".codex/prompts",
        ),
        "opencode" => (
            command_config("XDG_CONFIG_HOME", home().join(".config")).join("opencode/command"),
            ".opencode/command",
        ),
        "grok" => (home().join(".agents/commands"), ".grok/commands"),
        _ => return out,
    };
    out.extend(sorted_commands(&global, "user", None));
    if f == "claude" {
        let mut installed = vec![];
        for (name, p) in plugins(
            &command_config("CLAUDE_CONFIG_DIR", home().join(".claude")),
            false,
        ) {
            installed.extend(sorted_commands(&p.join("commands"), "plugin", Some(&name)))
        }
        installed.sort_by(|a, b| compare_names(field(a, "name"), field(b, "name")));
        out.extend(installed)
    }
    for p in projects(root).into_iter().rev() {
        out.extend(sorted_commands(&p.join(local), "project", None))
    }
    let mut seen = std::collections::HashSet::new();
    out.reverse();
    out.retain(|v| seen.insert(field(v, "name").to_lowercase()));
    out.reverse();
    out
}
fn skill_dirs(root: &Path, system: bool) -> Vec<PathBuf> {
    let mut dirs = vec![];
    for entry in fs::read_dir(root).into_iter().flatten().flatten() {
        let p = entry.path();
        if !p.is_dir() {
            continue;
        }
        let name = entry.file_name();
        if system && name == ".system" {
            dirs.extend(skill_dirs(&p, false))
        } else if !name.to_string_lossy().starts_with('.') {
            dirs.push(p)
        }
    }
    dirs
}
const AGY_DOT_DIRS: [&str; 4] = [".agents", ".agent", "_agents", "_agent"];
const AGY_PLUGIN_LAYOUTS: [&str; 5] = [
    "plugin.json",
    ".antigravity-plugin/plugin.json",
    ".gemini-plugin/plugin.json",
    ".claude-plugin/plugin.json",
    "gemini-extension.json",
];

fn agy_within(path: &Path, root: &Path) -> bool {
    let path = normalize(path);
    let root = normalize(root);
    #[cfg(windows)]
    let (path, root) = (
        PathBuf::from(path.to_string_lossy().to_lowercase()),
        PathBuf::from(root.to_string_lossy().to_lowercase()),
    );
    path.strip_prefix(root)
        .is_ok_and(|rel| !rel.to_string_lossy().starts_with("..\\"))
}

fn agy_canonical_within(path: &Path, root: &Path) -> bool {
    path.canonicalize().is_ok_and(|p| agy_within(&p, root))
}

fn agy_allowed(path: &Path, boundary: Option<&Path>) -> bool {
    boundary.is_none_or(|root| agy_canonical_within(path, root))
}

fn agy_basename(path: &Path) -> &str {
    path.file_name().and_then(|s| s.to_str()).unwrap_or("")
}

fn agy_relative(root: &Path, path: &Path) -> String {
    for common in root.ancestors() {
        if let Ok(suffix) = path.strip_prefix(common) {
            let mut rel = PathBuf::new();
            for _ in root.strip_prefix(common).unwrap().components() {
                rel.push("..");
            }
            if !suffix.as_os_str().is_empty() {
                rel.push(suffix);
            }
            return rel.to_string_lossy().replace('\\', "/");
        }
    }
    path.to_string_lossy().replace('\\', "/")
}

fn agy_strings(value: &Value) -> Vec<String> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(js_trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .collect()
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct AgyFilter {
    include_only: Arc<[String]>,
    exclude: Arc<[String]>,
}

impl AgyFilter {
    fn parse(value: &Value) -> Option<Self> {
        let include_only = agy_strings(&value["include_only"]);
        let exclude = agy_strings(&value["exclude"]);
        (!include_only.is_empty() || !exclude.is_empty()).then(|| Self {
            include_only: include_only.into(),
            exclude: exclude.into(),
        })
    }
}

fn agy_utf16_symbols(s: &str) -> impl Iterator<Item = char> + '_ {
    s.encode_utf16().map(|unit| {
        let n = u32::from(unit);
        char::from_u32(if n >= 0xd800 { n + 0x800 } else { n }).unwrap()
    })
}

enum AgyCharTest {
    Literal(char),
    Range(char, char),
    Escape(char),
    Dot,
    Class { negated: bool, terms: Vec<Self> },
}

impl AgyCharTest {
    fn accepts(&self, c: char) -> bool {
        match *self {
            Self::Literal(ch) => c == ch,
            Self::Range(low, high) => (low..=high).contains(&c),
            Self::Dot => c != '\n' && c != '\r',
            Self::Class { negated, ref terms } => {
                terms.iter().any(|term| term.accepts(c)) != negated
            }
            Self::Escape(escape) => {
                let matched = match escape.to_ascii_lowercase() {
                    'd' => c.is_ascii_digit(),
                    'w' => c.is_ascii_alphanumeric() || c == '_',
                    's' => matches!(c, ' ' | '\t' | '\n' | '\r' | '\x0c' | '\x0b'),
                    _ => return c == escape,
                };
                matched != escape.is_ascii_uppercase()
            }
        }
    }
}

enum AgyOp {
    Split(usize),
    Jump,
    Anchor(char),
    Char(AgyCharTest),
    Match,
}

struct AgyState {
    op: AgyOp,
    next: usize,
}

struct AgyFragment {
    start: usize,
    exits: Vec<usize>,
}

#[derive(Default)]
struct AgyGroup {
    alternatives: Option<AgyFragment>,
    sequence: Option<AgyFragment>,
}

struct AgyPattern<'a> {
    input: &'a [char],
    states: Vec<AgyState>,
}

impl AgyPattern<'_> {
    fn take(&mut self) -> Option<char> {
        let (&ch, rest) = self.input.split_first()?;
        self.input = rest;
        Some(ch)
    }

    fn consume(&mut self, ch: char) -> bool {
        if self.input.first() == Some(&ch) {
            self.input = &self.input[1..];
            return true;
        }
        false
    }

    fn emit(&mut self, op: AgyOp) -> Option<AgyFragment> {
        let start = self.states.len();
        if start >= 1024 {
            return None;
        }
        self.states.push(AgyState {
            op,
            next: usize::MAX,
        });
        Some(AgyFragment {
            start,
            exits: vec![start],
        })
    }

    fn patch(&mut self, exits: Vec<usize>, next: usize) {
        for index in exits {
            self.states[index].next = next;
        }
    }

    fn finish_branch(&mut self, group: &mut AgyGroup) -> Option<AgyFragment> {
        let right = match group.sequence.take() {
            Some(sequence) => sequence,
            None => self.emit(AgyOp::Jump)?,
        };
        if let Some(mut left) = group.alternatives.take() {
            let split = self.emit(AgyOp::Split(left.start))?;
            self.patch(split.exits, right.start);
            left.exits.extend(right.exits);
            left.start = split.start;
            Some(left)
        } else {
            Some(right)
        }
    }

    fn char_class(&mut self) -> Option<AgyCharTest> {
        let negated = self.consume('^');
        let mut terms = Vec::new();
        while terms.is_empty() || !self.consume(']') {
            let low = self.take()?;
            let term = if low == '\\' {
                AgyCharTest::Escape(self.take()?)
            } else if matches!(self.input, ['-', high, ..] if *high != ']') {
                self.take()?;
                self.consume('\\');
                let high = self.take()?;
                if low > high {
                    return None;
                }
                AgyCharTest::Range(low, high)
            } else {
                AgyCharTest::Literal(low)
            };
            terms.push(term);
        }
        Some(AgyCharTest::Class { negated, terms })
    }

    fn atom(&mut self, ch: char) -> Option<AgyFragment> {
        let op = match ch {
            '*' | '+' | '?' | '{' | '}' => return None,
            '^' | '$' => AgyOp::Anchor(ch),
            '[' => AgyOp::Char(self.char_class()?),
            '.' => AgyOp::Char(AgyCharTest::Dot),
            '\\' => {
                let escape = self.take()?;
                if matches!(escape, '1'..='9') {
                    return None;
                }
                AgyOp::Char(AgyCharTest::Escape(escape))
            }
            _ => AgyOp::Char(AgyCharTest::Literal(ch)),
        };
        self.emit(op)
    }

    fn postfix(&mut self, mut part: AgyFragment) -> Option<AgyFragment> {
        while let Some(&op @ ('*' | '+' | '?')) = self.input.first() {
            self.take()?;
            self.consume('?');
            let split = self.emit(AgyOp::Split(part.start))?;
            if op == '?' {
                part.exits.extend(split.exits);
            } else {
                self.patch(part.exits, split.start);
                part.exits = split.exits;
            }
            if op != '+' {
                part.start = split.start;
            }
        }
        Some(part)
    }

    fn compile(&mut self) -> Option<usize> {
        let mut parents = Vec::new();
        let mut group = AgyGroup::default();
        while let Some(ch) = self.take() {
            let atom = match ch {
                '(' => {
                    if self.consume('?') && !self.consume(':') {
                        return None;
                    }
                    parents.push(std::mem::take(&mut group));
                    continue;
                }
                ')' => {
                    let inner = self.finish_branch(&mut group)?;
                    group = parents.pop()?;
                    inner
                }
                '|' => {
                    group.alternatives = Some(self.finish_branch(&mut group)?);
                    continue;
                }
                _ => self.atom(ch)?,
            };
            let mut part = self.postfix(atom)?;
            if let Some(prev) = group.sequence.take() {
                self.patch(prev.exits, part.start);
                part.start = prev.start;
            }
            group.sequence = Some(part);
        }
        if !parents.is_empty() {
            return None;
        }
        let root = self.finish_branch(&mut group)?;
        let end = self.emit(AgyOp::Match)?.start;
        self.patch(root.exits, end);
        Some(root.start)
    }

    fn matches(&self, start: usize, name: &str) -> bool {
        let mut active = vec![start];
        let mut next = Vec::new();
        let mut visited = vec![usize::MAX; self.states.len()];
        let symbols = agy_utf16_symbols(name)
            .map(Some)
            .chain(std::iter::once(None));
        for (position, symbol) in symbols.enumerate() {
            while let Some(id) = active.pop() {
                if visited[id] == position {
                    continue;
                }
                visited[id] = position;
                let state = &self.states[id];
                match &state.op {
                    AgyOp::Split(other) => {
                        active.push(*other);
                        active.push(state.next);
                    }
                    AgyOp::Jump => active.push(state.next),
                    AgyOp::Anchor('^') if position == 0 => active.push(state.next),
                    AgyOp::Anchor('$') if symbol.is_none() => active.push(state.next),
                    AgyOp::Char(test) if symbol.is_some_and(|c| test.accepts(c)) => {
                        next.push(state.next)
                    }
                    AgyOp::Match if symbol.is_none() => return true,
                    _ => {}
                }
            }
            if next.is_empty() {
                return false;
            }
            std::mem::swap(&mut active, &mut next);
        }
        false
    }
}

fn agy_matches(name: &str, pattern: &str) -> bool {
    let input: Vec<_> = agy_utf16_symbols(pattern).take(513).collect();
    if input.len() > 512 {
        return name == pattern;
    }
    let mut parser = AgyPattern {
        input: &input,
        states: Vec::new(),
    };
    match parser.compile() {
        Some(start) => parser.matches(start, name),
        None => name == pattern,
    }
}

fn agy_passes(name: &str, filters: &[AgyFilter], rel: Option<&str>) -> bool {
    let matches = |pattern: &String| {
        agy_matches(name, pattern)
            || rel.filter(|&path| path != name).is_some_and(|path| {
                let normalized = pattern.replace('\\', "/");
                agy_matches(path, normalized.strip_prefix("./").unwrap_or(&normalized))
            })
    };
    filters.iter().all(|filter| {
        (filter.include_only.is_empty() || filter.include_only.iter().any(matches))
            && !filter.exclude.iter().any(matches)
    })
}

const MAX_AGY_MANIFEST_BYTES: u64 = 256 * 1024;
const MAX_AGY_MANIFEST_DEPTH: usize = 16;
const MAX_AGY_MANIFEST_EXPANSIONS: usize = 64;
const MAX_AGY_MANIFEST_TARGETS: usize = 256;

#[derive(Clone, Copy)]
enum AgyJsonField {
    Manifest,
    Plugins,
    PluginOverride,
    Skills,
    Entries,
    Entry,
    Strings,
    Text,
    Boolean,
}

impl AgyJsonField {
    fn member(self, name: &str) -> Option<Self> {
        use AgyJsonField::*;
        match (self, name) {
            (Manifest, "plugins") => Some(Plugins),
            (Plugins, _) => Some(PluginOverride),
            (PluginOverride, "enabled") | (Manifest, "disabled") => Some(Boolean),
            (Manifest, "skills") => Some(Skills),
            (Manifest, "entries" | "inherits") => Some(Entries),
            (Entry, "path") => Some(Text),
            (Manifest | Entry | Skills, "include_only" | "exclude") | (Skills, "paths") => {
                Some(Strings)
            }
            _ => None,
        }
    }

    fn read(self, raw: &[u8]) -> Option<Value> {
        use AgyJsonField::*;
        match (self, raw.first()?) {
            (Manifest | Plugins | PluginOverride | Skills | Entry, b'{') => {
                let mut fields = serde_json::Map::new();
                let mut members = agy_json_members(raw);
                while let Some(key) = members.next() {
                    let key: String = crate::jsjson::decode(key).ok()?;
                    let value = members.next()?;
                    if let Some(field) = self.member(&key) {
                        fields.insert(key, field.read(value).unwrap_or(Value::Null));
                    }
                }
                Some(Value::Object(fields))
            }
            (Strings | Skills | Entries, b'[') => {
                let element = if matches!(self, Entries) { Entry } else { Text };
                Some(Value::Array(
                    agy_json_members(raw)
                        .filter_map(|v| element.read(v))
                        .collect(),
                ))
            }
            (Text | Skills, b'"') => crate::jsjson::decode(raw).ok(),
            (Boolean, b't' | b'f') => Some(Value::Bool(raw == b"true")),
            _ => None,
        }
    }
}

fn agy_json_members(container: &[u8]) -> impl Iterator<Item = &[u8]> {
    let mut rest = container[1..container.len() - 1].trim_ascii();
    std::iter::from_fn(move || {
        let mut stream =
            serde_json::Deserializer::from_slice(rest).into_iter::<serde::de::IgnoredAny>();
        stream.next()?.ok()?;
        let (value, tail) = rest.split_at(stream.byte_offset());
        let tail = tail.trim_ascii_start();
        rest = tail
            .strip_prefix(b",")
            .or_else(|| tail.strip_prefix(b":"))
            .unwrap_or(tail)
            .trim_ascii_start();
        Some(value)
    })
}

fn agy_read_json(path: &Path) -> Option<Arc<Value>> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(nix::libc::O_NONBLOCK);
    }
    let file = options.open(path).ok()?;
    let metadata = file.metadata().ok()?;
    if !metadata.is_file() || metadata.len() > MAX_AGY_MANIFEST_BYTES {
        return None;
    }
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    file.take(MAX_AGY_MANIFEST_BYTES + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() as u64 > MAX_AGY_MANIFEST_BYTES {
        return None;
    }
    let text = String::from_utf8_lossy(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes));
    serde_json::from_slice::<serde::de::IgnoredAny>(text.as_bytes()).ok()?;
    AgyJsonField::Manifest
        .read(text.as_bytes().trim_ascii())
        .map(Arc::new)
}

fn agy_absolute(path: &Path) -> PathBuf {
    normalize(&std::path::absolute(path).unwrap_or_else(|_| path.to_owned()))
}

#[derive(Clone, PartialEq, Eq, Hash)]
struct AgyTarget {
    dir: PathBuf,
    filters: Vec<AgyFilter>,
}

#[derive(Clone, PartialEq, Eq, Hash)]
struct AgyManifestRoots {
    primary: PathBuf,
    fallback: Option<PathBuf>,
    workspace: Option<PathBuf>,
    boundary: Option<PathBuf>,
}

impl AgyManifestRoots {
    fn target(&self, entry: &Value, filters: &[AgyFilter]) -> Option<AgyTarget> {
        let path = js_trim(entry.get("path")?.as_str()?);
        if path.is_empty() {
            return None;
        }
        let expanded = if path == "~" {
            skill_home()
        } else if let Some(suffix) = path.strip_prefix("~/").or_else(|| path.strip_prefix("~\\")) {
            skill_home().join(suffix.trim_start_matches(std::path::is_separator))
        } else {
            PathBuf::from(path)
        };
        let mut dir = normalize(&self.primary.join(&expanded));
        if let Some(root) = &self.fallback {
            if expanded.is_relative() && root != &self.primary && !dir.exists() {
                dir = normalize(&root.join(expanded));
            }
        }
        if self
            .boundary
            .as_ref()
            .is_some_and(|root| !agy_canonical_within(&dir, root))
        {
            return None;
        }
        let mut filters = filters.to_vec();
        filters.extend(AgyFilter::parse(entry));
        Some(AgyTarget { dir, filters })
    }

    fn for_child(&self, path: &Path) -> Self {
        if let Some(workspace) = self
            .workspace
            .as_ref()
            .filter(|root| agy_within(path, root))
        {
            Self {
                primary: workspace.clone(),
                ..self.clone()
            }
        } else {
            Self {
                primary: path.parent().unwrap_or(path).to_owned(),
                fallback: None,
                workspace: None,
                boundary: self.boundary.clone(),
            }
        }
    }
}

#[derive(Default)]
struct AgyExpansion {
    depth: usize,
    blocked: HashSet<PathBuf>,
    targets: Vec<AgyTarget>,
}

impl AgyExpansion {
    fn append(&mut self, target: AgyTarget, seen: &mut HashSet<AgyTarget>) {
        if seen.insert(target.clone()) {
            self.targets.push(target);
        }
    }
}

#[derive(Default)]
struct AgyManifests {
    documents: HashMap<PathBuf, Option<Arc<Value>>>,
    expansions: HashMap<(PathBuf, AgyManifestRoots, Vec<AgyFilter>), Arc<AgyExpansion>>,
    expansion_count: usize,
}

impl AgyManifests {
    fn json(&mut self, path: &Path) -> Option<Arc<Value>> {
        self.documents
            .entry(agy_absolute(path))
            .or_insert_with_key(|path| agy_read_json(path))
            .clone()
    }

    fn targets(
        &mut self,
        manifest: &Path,
        primary: &Path,
        fallback: Option<&Path>,
        workspace: Option<&Path>,
        boundary: Option<&Path>,
    ) -> Vec<AgyTarget> {
        let roots = AgyManifestRoots {
            primary: agy_absolute(primary),
            fallback: fallback.map(agy_absolute),
            workspace: workspace.map(agy_absolute),
            boundary: boundary.map(Path::to_owned),
        };
        self.expand(&agy_absolute(manifest), &roots, &[], &mut HashSet::new())
            .targets
            .clone()
    }

    fn expand(
        &mut self,
        manifest: &Path,
        roots: &AgyManifestRoots,
        filters: &[AgyFilter],
        ancestors: &mut HashSet<PathBuf>,
    ) -> Arc<AgyExpansion> {
        let depth = ancestors.len();
        if depth > MAX_AGY_MANIFEST_DEPTH {
            return Arc::default();
        }
        let canonical = manifest.canonicalize().ok();
        if roots
            .boundary
            .as_ref()
            .is_some_and(|root| canonical.as_ref().is_none_or(|p| !agy_within(p, root)))
        {
            return Arc::default();
        }
        let visit = canonical.unwrap_or_else(|| manifest.to_owned());
        if ancestors.contains(&visit) {
            return Arc::new(AgyExpansion {
                blocked: HashSet::from([visit]),
                ..AgyExpansion::default()
            });
        }
        let key = (visit.clone(), roots.clone(), filters.to_vec());
        if let Some(cached) = self.expansions.get(&key) {
            if depth >= cached.depth && cached.blocked.is_subset(ancestors) {
                return Arc::clone(cached);
            }
        } else {
            if self.expansion_count >= MAX_AGY_MANIFEST_EXPANSIONS {
                return Arc::default();
            }
            self.expansion_count += 1;
        }
        let mut result = AgyExpansion {
            depth,
            ..AgyExpansion::default()
        };
        if let Some(raw) = visit.to_str().and_then(|_| self.json(&visit)) {
            let mut filters = filters.to_vec();
            let exclude = agy_strings(&raw["exclude"]);
            if !exclude.is_empty() {
                filters.push(AgyFilter {
                    include_only: Vec::new().into(),
                    exclude: exclude.into(),
                });
            }
            let mut seen = HashSet::new();
            for entry in raw["entries"].as_array().into_iter().flatten() {
                if result.targets.len() >= MAX_AGY_MANIFEST_TARGETS {
                    break;
                }
                if let Some(target) = roots.target(entry, &filters) {
                    result.append(target, &mut seen);
                }
            }
            ancestors.insert(visit.clone());
            let mut child_edges = HashSet::new();
            for entry in raw["inherits"].as_array().into_iter().flatten() {
                if result.targets.len() >= MAX_AGY_MANIFEST_TARGETS {
                    break;
                }
                let Some(edge) = roots.target(entry, &filters) else {
                    continue;
                };
                if !child_edges.insert(edge.clone()) {
                    continue;
                }
                let nested = self.expand(
                    &edge.dir,
                    &roots.for_child(&edge.dir),
                    &edge.filters,
                    ancestors,
                );
                result
                    .blocked
                    .extend(nested.blocked.iter().filter(|p| *p != &visit).cloned());
                for target in &nested.targets {
                    if result.targets.len() >= MAX_AGY_MANIFEST_TARGETS {
                        break;
                    }
                    result.append(target.clone(), &mut seen);
                }
            }
            ancestors.remove(&visit);
        }
        let result = Arc::new(result);
        self.expansions.insert(key, Arc::clone(&result));
        result
    }
}

fn agy_filtered_dirs(
    root: &Path,
    filters: &[AgyFilter],
    boundary: Option<&Path>,
    skills: bool,
) -> Vec<PathBuf> {
    let mut dirs = skill_dirs(root, false);
    dirs.retain(|dir| {
        dir.file_name().and_then(|n| n.to_str()).is_some() && agy_allowed(dir, boundary)
    });
    if filters.is_empty() {
        return dirs;
    }
    let mut seen: HashSet<_> = dirs.iter().cloned().collect();
    for pattern in filters.iter().flat_map(|f| f.include_only.iter()) {
        if !pattern.contains(['/', '\\']) {
            continue;
        }
        let rel = pattern.replace('\\', "/");
        let rel = rel.strip_prefix("./").unwrap_or(&rel);
        if rel.is_empty() || Path::new(rel).is_absolute() {
            continue;
        }
        let dir = normalize(&root.join(rel));
        if !agy_within(&dir, root) || seen.contains(&dir) || !agy_allowed(&dir, boundary) {
            continue;
        }
        let exists = if skills {
            dir.join("SKILL.md").exists()
        } else {
            dir.exists()
        };
        if exists {
            seen.insert(dir.clone());
            dirs.push(dir);
        }
    }
    dirs.retain(|dir| agy_passes(agy_basename(dir), filters, Some(&agy_relative(root, dir))));
    dirs
}

struct SkillDir {
    dir: PathBuf,
    boundary: Option<PathBuf>,
    namespace: Option<String>,
}

struct AgyDiscovery {
    manifests: AgyManifests,
    overrides: BTreeMap<String, bool>,
    candidates: Vec<SkillDir>,
}

impl AgyDiscovery {
    fn add_dirs(&mut self, dirs: Vec<PathBuf>, boundary: Option<&Path>, namespace: Option<&str>) {
        self.candidates.extend(dirs.into_iter().map(|dir| SkillDir {
            dir,
            boundary: boundary.map(Path::to_owned),
            namespace: namespace.map(str::to_owned),
        }));
    }

    fn enabled(&self, plugin: &Path, rel: Option<&str>, boundary: Option<&Path>) -> bool {
        if let Some(&enabled) = rel
            .and_then(|key| self.overrides.get(key))
            .or_else(|| self.overrides.get(agy_basename(plugin)))
        {
            return enabled;
        }
        let path = plugin.join("plugin.json");
        if path.exists() && !agy_allowed(&path, boundary) {
            return false;
        }
        !agy_read_json(&path).is_some_and(|m| m["disabled"] == true)
    }

    fn plugin_manifests<'a>(
        plugin: &'a Path,
        boundary: Option<&'a Path>,
    ) -> impl Iterator<Item = PathBuf> + 'a {
        AGY_PLUGIN_LAYOUTS
            .into_iter()
            .map(move |layout| plugin.join(layout))
            .filter(move |p| p.exists() && agy_allowed(p, boundary))
    }

    fn plugin(&mut self, plugin: &Path, boundary: Option<&Path>) {
        let canonical = boundary
            .is_none()
            .then(|| plugin.canonicalize().ok())
            .flatten();
        let plugin_boundary = boundary.or(canonical.as_deref());
        let manifest =
            Self::plugin_manifests(plugin, plugin_boundary).find_map(|p| self.manifests.json(&p));
        let mut filters = Vec::new();
        let mut dirs = Vec::new();
        for dot in std::iter::once("").chain(AGY_DOT_DIRS) {
            let path = plugin.join(dot).join("skills.json");
            if !agy_allowed(&path, plugin_boundary) {
                continue;
            }
            let Some(raw) = self.manifests.json(&path) else {
                continue;
            };
            filters.extend(AgyFilter::parse(&raw));
            for target in
                self.manifests
                    .targets(&path, plugin, Some(plugin), Some(plugin), plugin_boundary)
            {
                dirs.extend(agy_filtered_dirs(
                    &target.dir,
                    &target.filters,
                    plugin_boundary,
                    true,
                ));
            }
        }
        if let Some(skills) = manifest.as_ref().and_then(|m| m.get("skills")) {
            let paths = match skills {
                Value::String(s) => {
                    let s = js_trim(s);
                    if s.is_empty() {
                        vec![]
                    } else {
                        vec![s.to_owned()]
                    }
                }
                Value::Object(_) => {
                    filters.extend(AgyFilter::parse(skills));
                    agy_strings(&skills["paths"])
                }
                _ => agy_strings(skills),
            };
            for rel in paths {
                if Path::new(&rel).is_absolute() {
                    continue;
                }
                let dir = normalize(&plugin.join(rel));
                if !agy_within(&dir, plugin) || !agy_allowed(&dir, plugin_boundary) {
                    continue;
                }
                let file = dir.join("SKILL.md");
                if !file.exists() {
                    dirs.extend(agy_filtered_dirs(&dir, &filters, plugin_boundary, true));
                } else if agy_allowed(&file, plugin_boundary) {
                    dirs.push(dir);
                }
            }
        }
        dirs.extend(agy_filtered_dirs(
            &plugin.join("skills"),
            &filters,
            plugin_boundary,
            true,
        ));
        let mut seen = HashSet::new();
        dirs.retain(|dir| {
            agy_passes(
                agy_basename(dir),
                &filters,
                Some(&agy_relative(plugin, dir)),
            ) && seen.insert(dir.clone())
        });
        self.add_dirs(dirs, boundary, Some(agy_basename(plugin)));
    }

    fn plugins_root(
        &mut self,
        root: &Path,
        filters: &[AgyFilter],
        boundary: Option<&Path>,
        require_manifest: bool,
    ) {
        for dir in agy_filtered_dirs(root, filters, boundary, false) {
            if require_manifest && Self::plugin_manifests(&dir, boundary).next().is_none() {
                continue;
            }
            if self.enabled(&dir, Some(&agy_relative(root, &dir)), boundary) {
                self.plugin(&dir, boundary);
            }
        }
    }

    fn declarations(
        &mut self,
        dot: &Path,
        primary: &Path,
        repo: Option<&Path>,
        workspace: Option<&Path>,
        boundary: Option<&Path>,
    ) {
        for target in
            self.manifests
                .targets(&dot.join("skills.json"), primary, repo, workspace, boundary)
        {
            self.add_dirs(
                agy_filtered_dirs(&target.dir, &target.filters, boundary, true),
                boundary,
                None,
            );
        }
        for target in self.manifests.targets(
            &dot.join("plugins.json"),
            primary,
            repo,
            workspace,
            boundary,
        ) {
            self.plugins_root(&target.dir, &target.filters, boundary, false);
            if agy_allowed(&target.dir, boundary)
                && agy_passes(agy_basename(&target.dir), &target.filters, None)
                && Self::plugin_manifests(&target.dir, boundary)
                    .next()
                    .is_some()
                && self.enabled(&target.dir, None, boundary)
            {
                self.plugin(&target.dir, boundary);
            }
        }
    }
}

fn agy_skill_dirs(root: &Path) -> Vec<SkillDir> {
    let home = agy_absolute(&skill_home());
    let config = agy_absolute(&config("agy"));
    let legacy = home.join(".gemini/antigravity-cli");
    let config_json = agy_read_json(&config.join("config.json"));
    let overrides = config_json
        .as_ref()
        .and_then(|v| v["plugins"].as_object())
        .into_iter()
        .flatten()
        .filter_map(|(key, v)| v["enabled"].as_bool().map(|b| (key.clone(), b)))
        .collect();
    let mut discovery = AgyDiscovery {
        manifests: AgyManifests::default(),
        overrides,
        candidates: vec![],
    };
    let project_dirs = projects(root);
    let repo = project_dirs
        .last()
        .filter(|p| p.join(".git").exists())
        .map(PathBuf::as_path);
    let repo_boundary = repo.and_then(|p| p.canonicalize().ok());
    let bounded_projects: Vec<_> = project_dirs
        .iter()
        .filter_map(|p| Some((p, repo_boundary.clone().or_else(|| p.canonicalize().ok())?)))
        .collect();
    for (project, boundary) in &bounded_projects {
        for dot in AGY_DOT_DIRS {
            let dirs =
                agy_filtered_dirs(&project.join(dot).join("skills"), &[], Some(boundary), true);
            discovery.add_dirs(dirs, Some(boundary), None);
        }
        for dot in AGY_DOT_DIRS {
            discovery.plugins_root(
                &project.join(dot).join("plugins"),
                &[],
                Some(boundary),
                true,
            );
        }
    }
    for (project, boundary) in &bounded_projects {
        for dot in AGY_DOT_DIRS {
            discovery.declarations(
                &project.join(dot),
                project,
                repo,
                Some(project),
                Some(boundary),
            );
        }
    }
    discovery.manifests = AgyManifests::default();
    for dir in [
        home.join(".agents/skills"),
        config.join("skills"),
        legacy.join("skills"),
    ] {
        discovery.add_dirs(agy_filtered_dirs(&dir, &[], None, true), None, None);
    }
    for dir in [&config, &legacy] {
        discovery.plugins_root(&dir.join("plugins"), &[], None, true);
    }
    discovery.manifests = AgyManifests::default();
    discovery.declarations(&config, &config, None, None, None);
    discovery.candidates
}

fn generic_skill_dirs(f: &str, root: &Path) -> Vec<PathBuf> {
    let mut roots = vec![];
    for p in projects(root) {
        roots.push(p.join(".agents/skills"));
        match f {
            "claude" | "codex" | "grok" | "copilot" | "dsh" => {
                roots.push(p.join(format!(".{f}/skills")))
            }
            _ => {}
        }
        if f == "copilot" {
            roots.push(p.join(".github/skills"))
        }
    }
    roots.push(skill_home().join(".agents/skills"));
    if matches!(f, "claude" | "codex" | "grok" | "copilot" | "dsh") {
        roots.push(config(f).join("skills"))
    }
    let mut dirs = vec![];
    for root in roots {
        dirs.extend(skill_dirs(
            &root,
            f == "codex" && (root.ends_with(".codex/skills") || root == config(f).join("skills")),
        ))
    }
    for (_, plugin) in plugins(&config(f), true) {
        dirs.extend(skill_dirs(&plugin.join("skills"), false))
    }
    if f == "codex" {
        dirs.extend(skill_dirs(Path::new("/etc/codex/skills"), true))
    }
    dirs
}

const MAX_SKILL_BYTES: usize = 128 * 1024;

fn discover_skills(f: &str, root: &Path, lookup: Option<&str>) -> Vec<Value> {
    let dirs = if f == "agy" {
        agy_skill_dirs(root)
    } else {
        generic_skill_dirs(f, root)
            .into_iter()
            .map(|dir| SkillDir {
                dir,
                boundary: None,
                namespace: None,
            })
            .collect()
    };
    let mut found = BTreeMap::new();
    for SkillDir {
        dir,
        boundary,
        namespace,
    } in dirs
    {
        let mut open = fs::OpenOptions::new();
        open.read(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            open.custom_flags(nix::libc::O_NONBLOCK);
        }
        let mut path = dir.join("SKILL.md");
        if let Some(boundary) = boundary {
            let Ok(resolved) = path.canonicalize() else {
                continue;
            };
            if resolved.to_str().is_none() || !agy_within(&resolved, &boundary) {
                continue;
            }
            path = resolved;
        }
        let Ok(file) = open.open(path) else {
            continue;
        };
        let Ok(info) = file.metadata() else { continue };
        if !info.is_file() {
            continue;
        }
        let mut bytes = vec![];
        if file
            .take(MAX_SKILL_BYTES as u64 + 1)
            .read_to_end(&mut bytes)
            .is_err()
        {
            continue;
        }
        let (fields, body) = frontmatter(&String::from_utf8_lossy(&bytes));
        let mut name = js_trim(field(&fields, "name"));
        if name.is_empty() {
            let Some(basename) = dir.file_name().and_then(|s| s.to_str()) else {
                continue;
            };
            name = basename;
        }
        let qualified;
        if let Some(namespace) = namespace.as_deref().map(js_trim).filter(|s| !s.is_empty()) {
            if !name
                .strip_prefix(namespace)
                .is_some_and(|s| s.starts_with(':'))
            {
                qualified = format!("{namespace}:{name}");
                name = &qualified;
            }
        }
        if let Some(target) = lookup {
            if target == name {
                return vec![
                    json!({"name":name,"description":fields["description"],"body":body,"oversized":info.len()>MAX_SKILL_BYTES as u64 || bytes.len()>MAX_SKILL_BYTES}),
                ];
            }
            continue;
        }
        found.entry(name.to_owned()).or_insert_with(|| {
            let mut v = json!({"name":name});
            if let Some(d) = fields["description"].as_str() {
                v["description"] = json!(js_trim(d))
            }
            v
        });
    }
    let mut out: Vec<_> = found.into_values().collect();
    out.sort_by(|a, b| compare_names(field(a, "name"), field(b, "name")));
    out
}
fn skills(f: &str, root: &Path) -> Vec<Value> {
    discover_skills(f, root, None)
}

pub fn resolve_skill(f: &str, root: &Path, name: &str) -> Result<String, String> {
    let requested_name = name;
    let name = js_trim(name);
    if name.encode_utf16().count() > 128
        || name.is_empty()
        || matches!(name, "." | "..")
        || name.contains(['/', '\\', '\0'])
    {
        return Err("Invalid skill name".into());
    }
    let skill = discover_skills(&js_trim(f).to_lowercase(), root, Some(name))
        .pop()
        .ok_or_else(|| format!("Skill not found: {requested_name}"))?;
    if skill["oversized"] == true {
        return Err("Skill is too large to load (maximum 131072 bytes)".into());
    }
    let description = skill["description"]
        .as_str()
        .map(js_trim)
        .filter(|s| !s.is_empty())
        .map(|s| format!("\nDescription: {s}"))
        .unwrap_or_default();
    Ok(format!(
        "Skill: {name}{description}\n\n{}",
        field(&skill, "body")
    ))
}

pub fn register(manager: &RpcHandlerManager, root: &Path) {
    for method in ["listSlashCommands", "listSkills"] {
        let root = root.to_owned();
        manager.register(method, move |v| {
            let root = root.clone();
            async move {
                let reply = tokio::task::spawn_blocking(move || {
                    if method == "listSkills" {
                        let flavor =
                            js_trim(v["flavor"].as_str().unwrap_or("claude")).to_lowercase();
                        let items = skills(&flavor, &root);
                        json!({"success":true,"skills":items})
                    } else {
                        let items = commands(field(&v, "agent"), &root);
                        json!({"success":true,"commands":items})
                    }
                })
                .await
                .map_err(|e| e.to_string())?;
                Ok(Some(reply))
            }
        });
    }
}

#[cfg(test)]
#[path = "tests_discovery.rs"]
mod tests_discovery;
