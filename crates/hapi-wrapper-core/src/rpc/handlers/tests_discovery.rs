use super::*;
use tempfile::tempdir;
fn write(path: &Path, body: &str) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, body).unwrap()
}

#[cfg(unix)]
#[test]
fn command_scan_skips_symlink() {
    let dir = tempdir().unwrap();
    let target = dir.path().join("target.txt");
    write(&target, "linked command");
    std::os::unix::fs::symlink(&target, dir.path().join("linked.md")).unwrap();
    write(&dir.path().join("regular.md"), "regular command");

    assert_eq!(
        sorted_commands(dir.path(), "project", None),
        vec![
            json!({"name":"regular","description":"Custom command","source":"project","content":"regular command"})
        ]
    );
}

#[cfg(unix)]
#[test]
fn command_scan_skips_fifo_without_a_writer() {
    let dir = tempdir().unwrap();
    let fifo = dir.path().join("pipe.md");
    nix::unistd::mkfifo(&fifo, nix::sys::stat::Mode::S_IRWXU).unwrap();
    write(&dir.path().join("regular.md"), "regular command");

    let commands_dir = dir.path().to_owned();
    let (send, receive) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = send.send(sorted_commands(&commands_dir, "project", None));
    });
    let commands = receive
        .recv_timeout(std::time::Duration::from_secs(5))
        .expect("command scan blocked on a FIFO without a writer");
    assert_eq!(
        commands,
        vec![
            json!({"name":"regular","description":"Custom command","source":"project","content":"regular command"})
        ]
    );
}

fn commands_and_skills() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let child = root.join("sub");
    fs::create_dir(root.join(".git")).unwrap();
    for (f, subdir, expected) in [
        ("claude", ".claude/commands", "doctor"),
        ("codex", ".codex/prompts", "agent"),
        ("opencode", ".opencode/command", "init"),
        ("grok", ".grok/commands", "always-approve"),
    ] {
        write(&root.join(subdir).join("status.md"), "repo");
        write(
            &child.join(subdir).join("status.md"),
            "---\ndescription: near\n---\n\nbody",
        );
        write(&child.join(subdir).join("nested/start.md"), "nested");
        let cmds = commands(f, &child);
        assert!(cmds.iter().any(|v| v["name"] == expected));
        assert!(cmds.iter().any(|v| v["name"] == "nested:start"));
        let status: Vec<_> = cmds.iter().filter(|v| v["name"] == "status").collect();
        assert_eq!(
            status,
            vec![
                &json!({"name":"status","source":"project","description":"near","content":"body"})
            ]
        );
    }
    for (f, expected) in [
        ("agy", "swarm"),
        ("copilot", "fleet"),
        ("unknown", "doctor"),
    ] {
        assert!(commands(f, &child).iter().any(|v| v["name"] == expected))
    }
    for (f, subdir) in [
        ("codex", ".codex/skills/.system"),
        ("claude", ".claude/skills"),
        ("grok", ".grok/skills"),
        ("copilot", ".github/skills"),
        ("agy", "_agent/skills"),
        ("dsh", ".dsh/skills"),
    ] {
        let name = format!("test-skill-{f}");
        write(
            &child.join(subdir).join(&name).join("SKILL.md"),
            "# fallback",
        );
        assert!(skills(f, &child).iter().any(|v| v["name"] == name));
    }
    write(
        &root.join(".agents/skills/one/SKILL.md"),
        "---\nname: example\ndescription: far\n---\n",
    );
    write(
        &child.join(".agents/skills/one/SKILL.md"),
        "---\nname: example\ndescription: near\n---\n",
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        symlink(
            root.join(".agents/skills/one"),
            child.join(".agents/skills/link"),
        )
        .unwrap();
        let result = skills("claude", &child);
        assert_eq!(result.iter().filter(|v| v["name"] == "example").count(), 1);
        fs::remove_file(child.join(".agents/skills/link")).unwrap();
    }
    assert!(skills("claude", &child).contains(&json!({"name":"example","description":"near"})));
    fs::remove_dir(root.join(".git")).unwrap();
    assert_eq!(projects(&child), vec![child.as_path()]);
}
#[test]
fn installed_skill_and_command_excerpts() {
    let (skill, body) = frontmatter(
        r#"---
name: context7-mcp
description: This skill should be used when the user asks about libraries, frameworks, API references, or needs code examples. Activates for setup questions, code generation involving libraries, or mentions of specific frameworks like React, Vue, Next.js, Prisma, Supabase, etc.
---

When the user asks about libraries, frameworks, or needs code examples, use Context7 to fetch current documentation instead of relying on training data.
"#,
    );
    assert_eq!(skill["name"], "context7-mcp");
    assert!(field(&skill, "description").ends_with("Prisma, Supabase, etc."));
    assert!(body.starts_with("When the user asks"));
    let (command, body) = frontmatter(
        r#"---
description: '初始化 OpenSpec (OPSX) 环境 + 验证多模型 MCP 工具'
---
<!-- CCG:SPEC:INIT:START -->
**Core Philosophy**
- OPSX provides the specification framework; CCG adds multi-model collaboration.
- This phase ensures all tools are ready before any development work begins.
"#,
    );
    assert_eq!(
        command["description"],
        "初始化 OpenSpec (OPSX) 环境 + 验证多模型 MCP 工具"
    );
    assert!(body.starts_with("<!-- CCG:SPEC:INIT:START -->"));
}
#[test]
fn yaml12_string_fields_and_delimiters() {
    for (yaml, want) in [
        (
            "description: plain\n  continuation",
            json!({"description":"plain continuation"}),
        ),
        (
            "description: \"quoted\n  continuation\" # comment",
            json!({"description":"quoted continuation"}),
        ),
        (
            "description: 'quote' # comment\nname: inf",
            json!({"name":"inf","description":"quote"}),
        ),
        ("description: nan\nname: 23", json!({"description":"nan"})),
        ("name: [a,\n b]\ndescription: true", json!({})),
        (
            "description: >-\n  first\n  second",
            json!({"description":"first second"}),
        ),
        (
            "description: |\n  first\n  second",
            json!({"description":"first\nsecond\n"}),
        ),
    ] {
        assert_eq!(
            frontmatter(&format!("---\r\n{yaml}\r\n---\r\nbody")),
            (want, "body".into())
        );
    }
    for raw in [
        "---\ndescription: [unclosed\n---\nbody",
        "---\nname: first\nname: duplicate\n---\nbody",
    ] {
        assert_eq!(frontmatter(raw), (Value::Null, raw.into()));
    }
    assert_eq!(frontmatter("---\nname: skill\n---").0["name"], "skill");
}

#[test]
fn lookup_resolves_relative_project_and_flavor() {
    let cwd = std::env::current_dir().unwrap();
    let tmp = tempfile::tempdir_in(&cwd).unwrap();
    let root = tmp.path();
    fs::create_dir(root.join(".git")).unwrap();
    let skill = root.join(".claude/skills/review-round-one");
    fs::create_dir_all(&skill).unwrap();
    fs::write(skill.join("SKILL.md"), "skill body").unwrap();
    let child = root.join("nested");
    fs::create_dir(&child).unwrap();
    let relative = child.strip_prefix(&cwd).unwrap().join("unused/..");
    assert_eq!(
        resolve_skill(" Claude ", &relative, " review-round-one ").unwrap(),
        "Skill: review-round-one\n\nskill body"
    );
}

#[test]
fn lookup_validates_js_name_length() {
    for name in ["   ", &"😀".repeat(65), "../x"] {
        assert_eq!(
            resolve_skill("claude", Path::new("."), name).unwrap_err(),
            "Invalid skill name"
        );
    }
}

#[cfg(target_os = "linux")]
fn write_agy_non_utf8_paths(base: &Path) {
    use std::ffi::OsStr;
    use std::os::unix::ffi::OsStrExt;

    let invalid_name = OsStr::from_bytes(b"invalid-\xff");
    let plugin = base.join("project/child/.agent/plugins").join(invalid_name);
    write(&plugin.join("plugin.json"), "{}");
    write(
        &plugin.join("skills/unix-visible/SKILL.md"),
        "invalid plugin",
    );
    write(
        &base
            .join("home/.gemini/config/skills")
            .join(invalid_name)
            .join("SKILL.md"),
        "---\nname: unix-visible\n---\ninvalid user directory",
    );
    write(
        &base.join("home/.gemini/antigravity-cli/skills/unix-visible/SKILL.md"),
        "valid user directory",
    );
    let project = base.join("project");
    let target = project.join(OsStr::from_bytes(b"review-\xff.md"));
    write(&target, "project review");
    let link_dir = project.join("child/.agent/skills/linked-review");
    fs::create_dir_all(&link_dir).unwrap();
    std::os::unix::fs::symlink(target, link_dir.join("SKILL.md")).unwrap();
    write(
        &base.join("home/.gemini/config/skills/linked-review/SKILL.md"),
        "user review",
    );
    let sandbox = base.join("manifest-links");
    for (scope, manifest_dir, name) in [
        ("project", ".agents", "project-manifest-only"),
        ("home/.gemini/config", "", "user-manifest-only"),
    ] {
        let scope = sandbox.join(scope);
        let dir = scope.join(manifest_dir);
        let target = OsStr::from_bytes(b"m-\xff.json");
        write(&dir.join(target), r#"{"entries":[{"path":"pool"}]}"#);
        std::os::unix::fs::symlink(target, dir.join("skills.json")).unwrap();
        write(&scope.join("pool").join(name).join("SKILL.md"), name);
    }
}

fn write_agy_numeric_metadata(base: &Path) {
    let plugins = base.join("home/.gemini/config/plugins");
    write(
        &plugins.join("overflow-off/plugin.json"),
        r#"{"disabled":true,"versionNumber":1e400}"#,
    );
    write(
        &plugins.join("overflow-off/skills/hidden/SKILL.md"),
        "disabled despite an unrelated large number",
    );
    write(
        &plugins.join("overflow-on/plugin.json"),
        &format!(
            r#"{{"skills":[1e400,"custom"],"metadata":{}1e400{}}}"#,
            "[".repeat(400),
            "]".repeat(400)
        ),
    );
    write(
        &plugins.join("overflow-on/custom/SKILL.md"),
        "custom path with unrelated numeric metadata",
    );
}

fn write_agy_plugin_cases(base: &Path) {
    let child = base.join("project/child");
    let plugins = child.join(".agent/plugins");
    let user_plugins = base.join("home/.gemini/config/plugins");
    write(
        &user_plugins.join("gamma/skills.json"),
        r#"{"entries":[{"path":"../sibling"}]}"#,
    );
    write(
        &user_plugins.join("sibling/outside-declaration/SKILL.md"),
        "sibling outside the user plugin",
    );
    let borrower = plugins.join("borrower");
    write(
        &borrower.join("plugin.json"),
        r#"{"skills":"../other-plugin/skills"}"#,
    );
    write(
        &borrower.join("skills/own/SKILL.md"),
        "borrower conventional skill",
    );
    write(
        &plugins.join("other-plugin/skills/borrowed/SKILL.md"),
        "manifestless sibling",
    );

    let curated = plugins.join("curated");
    write(
        &curated.join("plugin.json"),
        r#"{"skills":{"paths":["manual"],"include_only":["kept"]}}"#,
    );
    write(
        &curated.join("manual/kept/SKILL.md"),
        "selected by object declaration",
    );
    write(
        &curated.join("manual/omitted/SKILL.md"),
        "omitted custom skill",
    );
    write(
        &curated.join("skills/hidden/SKILL.md"),
        "omitted conventional skill",
    );

    let single = child.join("packages/single");
    write(&single.join("plugin.json"), r#"{"skills":"  custom  "}"#);
    write(
        &single.join("custom/direct/SKILL.md"),
        "plugin target with string declaration",
    );
    fs::create_dir_all(child.join("selector-root")).unwrap();
    write(
        &child.join("elsewhere/skill/SKILL.md"),
        "---\nname: escaped-selector\n---\noutside the selector root",
    );

    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;

        let user_plugin = base.join("home/.gemini/config/plugins/bounded-user");
        write(&user_plugin.join("plugin.json"), "{}");
        write(
            &user_plugin.join("skills/inside/SKILL.md"),
            "inside user plugin",
        );
        let external = base.join("outside-plugin");
        write(&external.join("outside/SKILL.md"), "outside user plugin");
        symlink(external.join("outside"), user_plugin.join("skills/outside")).unwrap();

        write(&external.join("plugin.json"), r#"{"disabled":false}"#);
        for name in ["manifest-gate", "enable-gate"] {
            let plugin = plugins.join(name);
            write(&plugin.join("skills/local/SKILL.md"), "project plugin");
            symlink(external.join("plugin.json"), plugin.join("plugin.json")).unwrap();
        }
        write(
            &plugins.join("enable-gate/.antigravity-plugin/plugin.json"),
            "{}",
        );
    }
}

const AGY_FILTER_PATTERNS: &[(&str, &[&str], &[&str])] = &[
    (
        "branch-(a|b)(?:x)",
        &["branch-ax", "branch-bx"],
        &["branch-aby", "branch-b", "branch-cx"],
    ),
    (
        "group-(?=x)",
        &[
            #[cfg(unix)]
            "group-(?=x)",
        ],
        &["group-=x", "group-x"],
    ),
    (
        "range-[a-c][^a]",
        &["range-ab", "range-bc", "range-cz"],
        &["range-0b", "range-db", "range-ba"],
    ),
    (
        "star-ax*z",
        &["star-az", "star-axz", "star-axxxz"],
        &["star-ayz"],
    ),
    (
        "optional-ax?z",
        &["optional-az", "optional-axz"],
        &["optional-axxz", "optional-ayz"],
    ),
    (
        "dot-a.z",
        &["dot-axz"],
        &[
            "dot-az",
            "dot-axxz",
            #[cfg(unix)]
            "dot-a\rz",
        ],
    ),
];

fn write_agy_filter_edge(project: &Path) -> Value {
    let pool = project.join("repo-pool");
    let mut patterns = Vec::new();
    for &(pattern, matching, rejected) in AGY_FILTER_PATTERNS {
        patterns.push(pattern);
        for name in matching.iter().chain(rejected) {
            write(&pool.join(name).join("SKILL.md"), name);
        }
    }
    #[cfg(unix)]
    write(
        &pool.join("dot-a\nz/SKILL.md"),
        "---\nname: dot-line-feed\n---\nline feed",
    );
    json!({"path":"filters.json", "include_only":patterns})
}

fn write_agy_tree(base: &Path) {
    write_agy_plugin_cases(base);
    #[cfg(target_os = "linux")]
    write_agy_non_utf8_paths(base);
    let project = base.join("project");
    let child = project.join("child");
    let config = base.join("home/.gemini/config");
    for (path, manifest, body) in [
        (
            "project/child/.agents/plugins/alpha",
            "plugin.json",
            "near alpha",
        ),
        ("project/.agent/plugins/alpha", "plugin.json", "far alpha"),
        (
            "project/_agents/plugins/beta",
            ".antigravity-plugin/plugin.json",
            "beta",
        ),
        (
            "home/.gemini/config/plugins/gamma",
            ".gemini-plugin/plugin.json",
            "gamma",
        ),
        (
            "home/.gemini/antigravity-cli/plugins/delta",
            ".claude-plugin/plugin.json",
            "delta",
        ),
        (
            "project/child/catalog/group/epsilon",
            "gemini-extension.json",
            "epsilon",
        ),
    ] {
        let plugin = base.join(path);
        write(
            &plugin.join(manifest),
            &json!({"disabled": true, "skills": ["custom/review"]}).to_string(),
        );
        let header = if plugin.ends_with("beta") {
            "name: beta:review\n"
        } else {
            ""
        };
        write(
            &plugin.join("custom/review/SKILL.md"),
            &format!("---\n{header}description: Review\n---\n{body}"),
        );
    }
    write(
        &config.join("config.json"),
        &format!(
            "\u{feff}{}",
            json!({"plugins":{
                "alpha":{"enabled":true}, "off":{"enabled":false},
                "epsilon":{"enabled":false}, "group/epsilon":{"enabled":true},
                "manifest-gate":{"enabled":true}
            }})
        ),
    );
    write(&config.join("plugins/off/plugin.json"), "{}");
    write(
        &config.join("plugins/off/skills/not-enabled/SKILL.md"),
        "off",
    );
    write(
        &config.join("plugins/installed_plugins.json"),
        &json!({"plugins":{"generic":[{"installPath":base.join("new")}]}}).to_string(),
    );
    write(
        &child.join(".agent/plugins.json"),
        r#"{"entries":[{"path":"catalog","include_only":["group/epsilon"]},{"path":"packages/single"}]}"#,
    );
    let alpha = child.join(".agents/plugins/alpha");
    write(
        &alpha.join("skills.json"),
        r#"{"entries":[{"path":"manual"}],"exclude":["omit"]}"#,
    );
    write(
        &alpha.join("manual/declared/SKILL.md"),
        "root plugin manifest",
    );
    write(
        &alpha.join("skills/omit/SKILL.md"),
        "excluded by root plugin manifest",
    );
    let gamma = config.join("plugins/gamma");
    write(
        &gamma.join("extra/local/SKILL.md"),
        "plugin-local declaration",
    );
    write(
        &gamma.join("skills/hidden/SKILL.md"),
        "excluded conventional skill",
    );
    write(&gamma.join("budget.json"), "{}");
    let plugin_inherits: Vec<_> = (0..64)
        .map(|i| json!({"path":"budget.json", "exclude":[format!("unused-{i}")]}))
        .collect();
    write(
        &gamma.join(".agent/skills.json"),
        &json!({"entries":[{"path":"extra"}], "exclude":["hidden"], "inherits":plugin_inherits})
            .to_string(),
    );

    write(
        &project.join(".agent/skills/rank/SKILL.md"),
        "project conventional",
    );
    write(&child.join("pool/rank/SKILL.md"), "project declaration");
    write(
        &child.join("pool/team7/SKILL.md"),
        "declaring project first",
    );
    write(&project.join("pool/team7/SKILL.md"), "repo fallback loses");
    write(
        &config.join("skills/team7/SKILL.md"),
        "user conventional loses",
    );
    for name in [
        "team8",
        "team8x",
        "plain",
        "kit{2}",
        "kitt",
        "bad[",
        "excluded",
        "group/nested",
    ] {
        write(&project.join("repo-pool").join(name).join("SKILL.md"), name);
    }
    write(
        &base.join("external/from-user/SKILL.md"),
        "user declaration",
    );
    write(
        &base.join("external/agy/SKILL.md"),
        "user declaration loses",
    );
    write(
        &base.join("project-external/private/SKILL.md"),
        "outside the repository",
    );
    write(&base.join("home/tilde-home/SKILL.md"), "bare tilde");
    write(
        &base.join("home/tilde-pool/tilde-child/SKILL.md"),
        "home-relative path",
    );
    write(
        &config.join("skills.json"),
        &json!({"entries":[
            {"path":base.join("external")}, {"path":"~"}, {"path":"~/tilde-pool"}
        ]})
        .to_string(),
    );
    write(
        &config.join("skills/too-large/SKILL.md"),
        &"x".repeat(MAX_SKILL_BYTES + 1),
    );
    #[cfg(unix)]
    {
        let link = child.join("_agent/skills/outside/SKILL.md");
        fs::create_dir_all(link.parent().unwrap()).unwrap();
        std::os::unix::fs::symlink(base.join("external/from-user/SKILL.md"), link).unwrap();
    }

    write(
        &child.join("filters.json"),
        r#"{"entries":[{"path":"repo-pool"}],"inherits":[{"path":"filters.json"}]}"#,
    );
    write(
        &child.join("oversized.json"),
        &format!(
            r#"{{"entries":[{{"path":"repo-pool"}}]}}{}"#,
            " ".repeat(256 * 1024)
        ),
    );
    write(
        &child.join("cycle/catalog/guarded/skills/leaf/SKILL.md"),
        "plugin reached through former ancestor",
    );
    write(
        &child.join("cycle/ancestor.json"),
        r#"{"entries":[{"path":"cycle/catalog","include_only":["guarded"]}],"inherits":[{"path":"cycle/shared.json"}]}"#,
    );
    write(
        &child.join("cycle/shared.json"),
        r#"{"inherits":[{"path":"cycle/ancestor.json"}]}"#,
    );
    write(
        &child.join("cycle/other.json"),
        r#"{"inherits":[{"path":"cycle/shared.json"}]}"#,
    );
    write(
        &child.join(".agents/plugins.json"),
        r#"{"inherits":[{"path":"cycle/other.json"}]}"#,
    );
    let filter_edge = write_agy_filter_edge(&project);
    write(
        &child.join(".agents/skills.json"),
        &json!({
            "entries": [
                {"path":"pool"}, {"path":base.join("project-external")},
                {"path":"selector-root", "include_only":["../elsewhere/skill"]}
            ],
            "inherits": [
                {"path":"filters.json", "include_only":["^team\\d+$"]},
                {"path":"filters.json", "include_only":["plain", "kit{2}", "bad[", "./group/nested"]},
                {"path":"cycle/ancestor.json"},
                filter_edge,
                {"path":"oversized.json"}
            ]
        })
        .to_string(),
    );
    write(
        &project.join("deep-pool/reachable/SKILL.md"),
        "shallower revisit",
    );
    write(
        &project.join("late-pool/after-cap/SKILL.md"),
        "past expansion budget",
    );
    for depth in 1..=16 {
        write(
            &project.join(format!("level-{depth}.json")),
            &json!({"inherits":[{"path":format!("level-{}.json", depth + 1)}]}).to_string(),
        );
    }
    write(
        &project.join("level-15.json"),
        r#"{"inherits":[{"path":"level-16.json"},{"path":"depth-16.json"}]}"#,
    );
    write(
        &project.join("depth-16.json"),
        r#"{"entries":[{"path":"depth-pool","include_only":["at-depth-16"]}],"inherits":[{"path":"depth-17.json"}]}"#,
    );
    write(
        &project.join("depth-17.json"),
        r#"{"entries":[{"path":"depth-pool","include_only":["past-depth-16"]}]}"#,
    );
    for name in ["at-depth-16", "past-depth-16"] {
        write(
            &project.join("depth-pool").join(name).join("SKILL.md"),
            name,
        );
    }
    write(
        &project.join("level-17.json"),
        r#"{"entries":[{"path":"deep-pool"}]}"#,
    );
    let mut inherits = vec![
        json!({"path":"level-1.json"}),
        json!({"path":"level-16.json"}),
    ];
    for n in 0..64 {
        let path = format!("budget-{n}.json");
        write(&project.join(&path), "{}");
        inherits.push(json!({"path":path}));
    }
    write(
        &project.join("late.json"),
        r#"{"entries":[{"path":"late-pool"}]}"#,
    );
    inherits.push(json!({"path":"late.json"}));
    write(
        &project.join(".agents/skills.json"),
        &json!({"inherits":inherits}).to_string(),
    );
}

fn write_agy_budget_tree(root: &Path) {
    write(&root.join(".git"), "gitdir: elsewhere");
    write(&root.join("empty"), "");
    let mut entries: Vec<_> = (0..255)
        .map(|i| json!({"path":"empty", "exclude":[format!("unused-{i}")]}))
        .collect();
    for name in ["target-256", "target-257"] {
        entries.push(json!({"path":"pool", "include_only":[name]}));
    }
    write(
        &root.join(".agents/skills.json"),
        &json!({"entries":entries}).to_string(),
    );
    write(&root.join("empty.json"), "{}");
    let mut inherits: Vec<_> = (0..61)
        .map(|i| json!({"path":"empty.json", "exclude":[format!("unused-{i}")]}))
        .collect();
    for name in ["expansion-64", "expansion-65"] {
        let path = format!("{name}.json");
        write(
            &root.join(&path),
            &json!({"entries":[{"path":"pool","include_only":[name]}]}).to_string(),
        );
        inherits.push(json!({"path":path}));
    }
    write(
        &root.join(".agent/skills.json"),
        &json!({
            "entries": [{"path":"pool", "include_only":["next-manifest"]}], "inherits":inherits
        })
        .to_string(),
    );
    for name in [
        "target-256",
        "target-257",
        "next-manifest",
        "expansion-64",
        "expansion-65",
    ] {
        write(&root.join("pool").join(name).join("SKILL.md"), name);
    }
}

type AgyLookups = BTreeMap<String, Result<String, String>>;

fn check_agy_lookups(
    root: &Path,
    summaries: &[Value],
    lookups: &AgyLookups,
    cases: &[(&str, Option<&str>)],
) {
    for &(name, body) in cases {
        let listed = summaries.iter().any(|skill| skill["name"] == name);
        assert_eq!(listed, body.is_some(), "TypeScript listing {name}");
        if let Some(body) = body {
            let (_, actual) = lookups[name].as_ref().unwrap().split_once("\n\n").unwrap();
            assert_eq!(actual, body, "TypeScript lookup {name}");
        } else {
            assert_eq!(lookups[name], Err(format!("Skill not found: {name}")));
        }
    }
    for (name, expected) in lookups {
        assert_eq!(
            &resolve_skill("agy", root, name),
            expected,
            "agy lookup {name}"
        );
    }
}

#[tokio::test]
async fn supplied_runtime_and_discovery_roots() {
    let marker = "HAPI_DISCOVERY_SANDBOX";
    #[cfg(target_os = "linux")]
    if let Some(project) = std::env::var_os("HAPI_DISCOVERY_MANIFEST_PROJECT") {
        let root = Path::new(&project);
        let names = ["project-manifest-only", "user-manifest-only"];
        let oracle = std::process::Command::new("bun")
            .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../cli"))
            .args(["-e", r#"
                import { listSkills, resolveSkill } from './src/modules/common/skills';
                const [root, ...names] = process.argv.slice(1);
                const options = {flavor: 'agy'};
                const list = await listSkills(root, options);
                const lookups = await Promise.all(names.map(name => resolveSkill(name, root, options)));
                console.log(JSON.stringify([list, lookups]));
            "#])
            .arg(root)
            .args(names)
            .output().unwrap();
        assert!(
            oracle.status.success(),
            "{}",
            String::from_utf8_lossy(&oracle.stderr)
        );
        let expected: Value = serde_json::from_slice(&oracle.stdout).unwrap();
        assert_eq!(expected, json!([[], [null, null]]));
        let lookups = names.map(|name| match resolve_skill("agy", root, name) {
            Err(error) if error == format!("Skill not found: {name}") => Value::Null,
            result => json!(result),
        });
        assert_eq!(json!([skills("agy", root), lookups]), expected);
        return;
    }
    if let Some(dir) = std::env::var_os(marker) {
        let base = PathBuf::from(dir);
        let root = base.join("project/child");
        commands_and_skills();
        let manager = RpcHandlerManager::new("s");
        register(&manager, &root);
        let rpc = |m: &str, v: Value| {
            let req = json!({"method":format!("s:{m}"),"params":v.to_string()});
            let manager = &manager;
            async move {
                serde_json::from_str::<Value>(&manager.handle_request(&req).await.unwrap()).unwrap()
            }
        };
        let cmds = rpc("listSlashCommands", json!({"agent":"claude"})).await;
        let cmds = cmds["commands"].as_array().unwrap();
        assert!(cmds
            .iter()
            .any(|c| c["name"] == "p:run" && c["content"] == "new"));
        assert!(cmds
            .iter()
            .any(|c| c["name"] == "local" && c["source"] == "project"));
        for (f, expected) in [
            ("claude", "claude"),
            ("codex", "system"),
            ("dsh", "dsh"),
            ("grok", "grok"),
            ("copilot", "copilot"),
            ("agy", "agy"),
        ] {
            let reply = rpc("listSkills", json!({"flavor":f})).await;
            let skills = reply["skills"].as_array().unwrap();
            assert!(skills.contains(&json!({"name":expected})));
            assert!(skills.contains(&json!({"name":"shared","description":"project"})));
            if f == "claude" {
                assert!(skills.contains(&json!({"name":"plugin"})));
                assert!(!skills.contains(&json!({"name":"stale"})))
            }
        }
        let mut agy_cases = vec![
            ("alpha:review", Some("near alpha")),
            ("alpha:declared", Some("root plugin manifest")),
            ("alpha:omit", None),
            ("beta:review", Some("beta")),
            ("gamma:review", Some("gamma")),
            ("gamma:outside-declaration", None),
            ("delta:review", Some("delta")),
            ("epsilon:review", Some("epsilon")),
            (
                "single:direct",
                Some("plugin target with string declaration"),
            ),
            ("curated:kept", Some("selected by object declaration")),
            ("curated:omitted", None),
            ("curated:hidden", None),
            ("borrower:own", Some("borrower conventional skill")),
            ("borrower:borrowed", None),
            ("other-plugin:borrowed", None),
            ("escaped-selector", None),
            #[cfg(unix)]
            ("bounded-user:inside", Some("inside user plugin")),
            #[cfg(unix)]
            ("bounded-user:outside", None),
            #[cfg(unix)]
            ("enable-gate:local", None),
            #[cfg(unix)]
            ("manifest-gate:local", None),
            ("off:not-enabled", None),
            ("beta:beta:review", None),
            ("plugin", None),
            ("rank", Some("project conventional")),
            ("team7", Some("declaring project first")),
            ("team8", Some("team8")),
            ("team8x", None),
            ("plain", Some("plain")),
            ("kit{2}", Some("kit{2}")),
            ("kitt", None),
            ("bad[", Some("bad[")),
            ("nested", Some("group/nested")),
            ("excluded", None),
            ("private", None),
            ("outside", None),
            ("reachable", Some("shallower revisit")),
            ("at-depth-16", Some("at-depth-16")),
            ("past-depth-16", None),
            ("after-cap", None),
            ("gamma:local", Some("plugin-local declaration")),
            ("gamma:hidden", None),
            ("from-user", Some("user declaration")),
            ("tilde-home", Some("bare tilde")),
            ("tilde-child", Some("home-relative path")),
            (
                "guarded:leaf",
                Some("plugin reached through former ancestor"),
            ),
            ("agy", Some("body")),
            (
                "overflow-on:custom",
                Some("custom path with unrelated numeric metadata"),
            ),
            ("overflow-off:hidden", None),
            #[cfg(target_os = "linux")]
            ("unix-visible", Some("valid user directory")),
            #[cfg(target_os = "linux")]
            ("linked-review", Some("user review")),
        ];
        #[cfg(unix)]
        agy_cases.push(("dot-line-feed", None));
        for &(_, matching, rejected) in AGY_FILTER_PATTERNS {
            agy_cases.extend(matching.iter().map(|&name| (name, Some(name))));
            agy_cases.extend(rejected.iter().map(|&name| (name, None)));
        }
        let budget_cases = [
            ("target-256", Some("target-256")),
            ("target-257", None),
            ("next-manifest", Some("next-manifest")),
            ("expansion-64", Some("expansion-64")),
            ("expansion-65", None),
        ];
        let names = |cases: &[(&str, Option<&str>)]| {
            cases
                .iter()
                .map(|(name, _)| *name)
                .collect::<Vec<_>>()
                .join("\n")
        };
        let comparison = std::process::Command::new("bun")
            .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../cli"))
            .env("HAPI_TEST_AGY_NAMES", names(&agy_cases))
            .env("HAPI_TEST_AGY_BUDGET_NAMES", names(&budget_cases))
            .args(["-e", r#"
                import { listSlashCommands } from './src/modules/common/slashCommands';
                import { listSkills, resolveSkill } from './src/modules/common/skills';
                const root = process.env.HAPI_DISCOVERY_SANDBOX + '/project/child';
                const result = {};
                for (const flavor of ['claude','codex','opencode','grok','copilot','agy','pi','cursor','gemini','kimi','dsh','unknown']) {
                    result[flavor] = [await listSlashCommands(flavor, root), await listSkills(root, {flavor})];
                }
                const selected = await resolveSkill("same-root", root);
                async function lookupAll(root, names) {
                    const lookups = {};
                    for (const name of new Set(names)) {
                        try {
                            const skill = await resolveSkill(name, root, {flavor: 'agy'});
                            if (!skill) throw new Error(`Skill not found: ${name}`);
                            const description = skill.description ? `\nDescription: ${skill.description}` : '';
                            lookups[name] = {Ok: `Skill: ${skill.name}${description}\n\n${skill.body}`};
                        } catch (error) {
                            lookups[name] = {Err: error.message};
                        }
                    }
                    return lookups;
                }
                const names = [...result.agy[1].map(skill => skill.name), ...process.env.HAPI_TEST_AGY_NAMES.split('\n')];
                const budgetRoot = process.env.HAPI_DISCOVERY_SANDBOX + '/budget-project';
                console.log(JSON.stringify({
                    flavors: result,
                    selected_body: selected.body,
                    agy_lookups: await lookupAll(root, names),
                    budget_skills: await listSkills(budgetRoot, {flavor: 'agy'}),
                    budget_lookups: await lookupAll(budgetRoot, process.env.HAPI_TEST_AGY_BUDGET_NAMES.split('\n')),
                }));
            "#])
            .output().unwrap();
        assert!(
            comparison.status.success(),
            "{}",
            String::from_utf8_lossy(&comparison.stderr)
        );
        #[derive(serde::Deserialize)]
        struct Oracle {
            flavors: BTreeMap<String, Value>,
            selected_body: String,
            agy_lookups: AgyLookups,
            budget_skills: Vec<Value>,
            budget_lookups: AgyLookups,
        }
        let expected: Oracle = serde_json::from_slice(&comparison.stdout).unwrap();
        assert!(resolve_skill("claude", &root, "same-root")
            .unwrap()
            .ends_with(&format!("\n\n{}", expected.selected_body)));
        assert_eq!(
            expected.agy_lookups["alpha:review"].as_deref(),
            Ok("Skill: alpha:review\nDescription: Review\n\nnear alpha")
        );
        assert_eq!(
            expected.agy_lookups["beta:review"].as_deref(),
            Ok("Skill: beta:review\nDescription: Review\n\nbeta")
        );
        assert_eq!(
            expected.agy_lookups["too-large"],
            Err("Skill is too large to load (maximum 131072 bytes)".into())
        );
        check_agy_lookups(
            &root,
            expected.flavors["agy"][1].as_array().unwrap(),
            &expected.agy_lookups,
            &agy_cases,
        );
        let budget_root = base.join("budget-project");
        check_agy_lookups(
            &budget_root,
            &expected.budget_skills,
            &expected.budget_lookups,
            &budget_cases,
        );
        assert_eq!(skills("agy", &budget_root), expected.budget_skills);
        for (flavor, values) in expected.flavors {
            assert_eq!(
                commands(&flavor, &root),
                values[0].as_array().unwrap().clone(),
                "{flavor}"
            );
            assert_eq!(
                skills(&flavor, &root),
                values[1].as_array().unwrap().clone(),
                "{flavor}"
            );
        }
        return;
    }
    let dir = tempdir().unwrap();
    let base = dir.path();
    let write = |p: &str, data: &str| {
        let p = base.join(p);
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(p, data).unwrap()
    };
    for path in [
        "config/skills/claude",
        "codex/skills/.system/system",
        "dsh/skills/dsh",
        "grok/skills/grok",
        "home/.copilot/skills/copilot",
        "home/.gemini/antigravity-cli/skills/agy",
        "new/skills/plugin",
        "old/skills/stale",
    ] {
        write(&format!("{path}/SKILL.md"), "body")
    }
    write(
        "home/.agents/skills/shared/SKILL.md",
        "---\ndescription: global\n---\n",
    );
    write(
        "project/.agents/skills/shared/SKILL.md",
        "---\ndescription: project\n---\n",
    );
    fs::create_dir_all(base.join("project/child/nested")).unwrap();
    for sibling in ["z", "a", "b", "c"] {
        write(
            &format!("project/.agents/skills/{sibling}/SKILL.md"),
            &format!("---\nname: same-root\ndescription: {sibling}\n---\n{sibling}"),
        );
    }
    for (folder, scalar) in [
        ("null-upper", "NULL"),
        ("null-title", "Null"),
        ("null-quoted", r#""NULL""#),
    ] {
        write(
            &format!("project/.agents/skills/{folder}/SKILL.md"),
            &format!("---\nname: {scalar}\ndescription: {scalar}\n---\nbody"),
        );
    }
    write("project/.git", "gitdir: elsewhere");
    write("project/child/.claude/commands/local.md", "project");
    write(
        "config/commands/front.md",
        "---\ndescription: short\n---suffix\nbody",
    );
    write("config/commands/local.md", "user");
    write("old/commands/run.md", "old");
    write("new/commands/run.md", "new");
    write("config/plugins/installed_plugins.json",&json!({"plugins":{"p@market":[{"lastUpdated":"2026-01-02T03:00:00+05:00","installPath":base.join("old")},{"lastUpdated":"2026-01-01T24:00:00Z","installPath":base.join("new")}]}}).to_string());
    write_agy_tree(base);
    write_agy_budget_tree(&base.join("budget-project"));
    write_agy_numeric_metadata(base);
    let mut child = std::process::Command::new(std::env::current_exe().unwrap());
    child
        .args([
            "--exact",
            "rpc::handlers::discovery::tests_discovery::supplied_runtime_and_discovery_roots",
            "--nocapture",
        ])
        .env(marker, base)
        .env("HOME", base.join("home"))
        .env("USERPROFILE", base.join("home"))
        .env("XDG_CONFIG_HOME", base.join("xdg"))
        .env("CLAUDE_CONFIG_DIR", base.join("config"))
        .env("CODEX_HOME", base.join("codex"))
        .env("DSH_HOME", base.join("dsh"))
        .env("GROK_HOME", base.join("grok"));
    #[cfg(target_os = "linux")]
    {
        let sandbox = base.join("manifest-links");
        let result = child
            .env("HAPI_DISCOVERY_MANIFEST_PROJECT", sandbox.join("project"))
            .env("HOME", sandbox.join("home"))
            .output()
            .unwrap();
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
        child
            .env_remove("HAPI_DISCOVERY_MANIFEST_PROJECT")
            .env("HOME", base.join("home"));
    }
    let result = child.output().unwrap();
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
}

#[test]
fn frontmatter_accepts_scalar_aliases_within_budget() {
    let head = "label: &label Example\ndescription: *label";
    assert!(yaml_fields(head, 256).is_some());
    assert!(yaml_fields(head, 100).is_none());
    assert_eq!(
        frontmatter(&format!("---\n{head}\n---\nbody")).0["description"],
        "Example"
    );
}

#[cfg(target_os = "linux")]
#[test]
fn invalid_utf8_directory_cannot_provide_a_skill_name() {
    use std::ffi::OsStr;
    use std::os::unix::ffi::OsStrExt;
    let dir = tempdir().unwrap();
    let path = dir
        .path()
        .join(".agents/skills")
        .join(OsStr::from_bytes(&[0xff]))
        .join("SKILL.md");
    write(&path, "body");
    assert!(!skills("claude", dir.path())
        .iter()
        .any(|skill| skill["name"] == ""));
}

#[test]
fn skill_size_boundary() {
    let dir = tempdir().unwrap();
    let path = dir.path().join(".agents/skills/h3-boundary/SKILL.md");
    let body = "x".repeat(MAX_SKILL_BYTES);
    write(&path, &body);
    assert_eq!(
        resolve_skill("claude", dir.path(), "h3-boundary").unwrap(),
        format!("Skill: h3-boundary\n\n{body}")
    );
    write(&path, &(body + "x"));
    assert_eq!(
        resolve_skill("claude", dir.path(), "h3-boundary").unwrap_err(),
        "Skill is too large to load (maximum 131072 bytes)"
    );
}
