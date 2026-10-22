//! proc.list, proc.listeners, proc.kill_tree: new helper methods (ADR-0010) that replace `ps` and
//! `lsof` for the dev tools. All reads come from `/proc` (root injectable); the kill is `kill(2)`.

use std::collections::HashSet;
use std::time::{Duration, Instant};

use nix::sys::signal::{kill, Signal};
use nix::unistd::Pid;
use omnis_helper_proto::{Call, ErrorCode, ToolResult};
use serde_json::{json, Value};

use crate::common::{schema, PLAN_REASON, READ_REASON};
use crate::host::Host;
use crate::procfs::{self, ProcInfo};

pub const METHODS: &[&str] = &["proc.list", "proc.listeners", "proc.kill_tree"];

const MAX_ROWS: usize = 2000;
const MAX_TREE: usize = 5000;

pub fn handle(host: &Host, call: &Call) -> ToolResult {
    match call.method {
        "proc.list" => list(host, call),
        "proc.listeners" => listeners(host, call),
        "proc.kill_tree" => kill_tree(host, call),
        _ => ToolResult::unsupported(call.dry_run, "the helper does not implement that method"),
    }
}

fn row(info: &ProcInfo) -> Value {
    json!({
        "pid": info.pid,
        "ppid": info.ppid,
        "name": info.name,
        "state": info.state.to_string(),
        "uid": info.uid,
        "rss_bytes": info.rss_bytes,
        "cpu_ticks": info.cpu_ticks,
        "cmdline": info.cmdline.chars().take(512).collect::<String>(),
    })
}

fn pid_param(call: &Call, key: &str) -> Result<Option<u32>, ()> {
    if !call.params.has(key) {
        return Ok(None);
    }
    call.params.int(key).filter(|n| (1..=i64::from(u32::MAX)).contains(n)).map(|n| Some(n as u32)).ok_or(())
}

fn list(host: &Host, call: &Call) -> ToolResult {
    let dry = call.dry_run;
    let Ok(pid) = pid_param(call, "pid") else { return schema(dry) };
    let Ok(ppid) = pid_param(call, "ppid") else { return schema(dry) };
    let name = call.params.str("name").map(str::to_ascii_lowercase);
    let all = procfs::list(&host.proc_root);
    if all.is_empty() {
        return ToolResult::unsupported(dry, "the process table could not be read");
    }
    let mut rows: Vec<Value> = all
        .iter()
        .filter(|p| pid.is_none_or(|n| p.pid == n))
        .filter(|p| ppid.is_none_or(|n| p.ppid == n))
        .filter(|p| name.as_ref().is_none_or(|n| p.name.to_ascii_lowercase().contains(n.as_str())))
        .map(row)
        .collect();
    let truncated = rows.len() > MAX_ROWS;
    rows.truncate(MAX_ROWS);
    ToolResult::read(dry, json!({"processes": rows, "truncated": truncated}), READ_REASON)
}

fn listeners(host: &Host, call: &Call) -> ToolResult {
    let dry = call.dry_run;
    let Ok(port) = pid_param(call, "port") else { return schema(dry) };
    if port.is_some_and(|p| p > 65535) {
        return schema(dry);
    }
    let Ok(pid) = pid_param(call, "pid") else { return schema(dry) };
    let sockets = procfs::tcp_listeners(&host.proc_root);
    let owners = procfs::socket_owners(&host.proc_root);
    let mut rows: Vec<(u16, Value)> = sockets
        .into_iter()
        .filter(|(p, _, _)| port.is_none_or(|n| u32::from(*p) == n))
        .map(|(p, address, inode)| (p, address, owners.get(&inode).copied()))
        .filter(|(_, _, owner)| pid.is_none_or(|n| *owner == Some(n)))
        .map(|(p, address, owner)| {
            let name = owner.and_then(|o| procfs::process(&host.proc_root, o)).map(|info| info.name);
            (p, json!({"protocol": "tcp", "address": address, "port": p, "pid": owner, "name": name}))
        })
        .collect();
    rows.sort_by_key(|(p, _)| *p);
    ToolResult::read(dry, json!({"listeners": rows.into_iter().map(|(_, v)| v).collect::<Vec<_>>()}), READ_REASON)
}

fn signal_of(name: &str) -> Option<Signal> {
    match name {
        "TERM" => Some(Signal::SIGTERM),
        "KILL" => Some(Signal::SIGKILL),
        "INT" => Some(Signal::SIGINT),
        "HUP" => Some(Signal::SIGHUP),
        _ => None,
    }
}

/// `root` and all its descendants, children before parents.
pub fn tree_leaf_first(all: &[ProcInfo], root: u32) -> Vec<u32> {
    let children = procfs::children(all);
    let mut order = vec![root];
    let mut seen: HashSet<u32> = HashSet::from([root]);
    let mut index = 0;
    while index < order.len() && order.len() < MAX_TREE {
        let current = order[index];
        index += 1;
        for child in children.get(&current).into_iter().flatten() {
            if seen.insert(*child) {
                order.push(*child);
            }
        }
    }
    order.reverse();
    order
}

fn ancestors(all: &[ProcInfo], mut pid: u32) -> HashSet<u32> {
    let mut found = HashSet::new();
    while let Some(info) = all.iter().find(|p| p.pid == pid) {
        if !found.insert(pid) || info.ppid == 0 {
            break;
        }
        pid = info.ppid;
    }
    found
}

fn alive(host: &Host, pid: u32) -> bool {
    procfs::process(&host.proc_root, pid).is_some_and(|info| info.state != 'Z' && info.state != 'X')
}

fn kill_tree(host: &Host, call: &Call) -> ToolResult {
    let dry = call.dry_run;
    let Ok(Some(root)) = pid_param(call, "pid") else { return schema(dry) };
    let signal_name = call.params.str("signal").unwrap_or("TERM");
    let Some(signal) = signal_of(signal_name) else { return schema(dry) };
    if root <= 1 {
        return ToolResult::denied(dry, "the init process cannot be signalled");
    }
    let all = procfs::list(&host.proc_root);
    let me = std::process::id();
    // Never take down the helper, or anything above it (the server, the harness, the shell).
    if ancestors(&all, me).contains(&root) {
        return ToolResult::denied(dry, "refusing to signal the helper or one of its parents");
    }
    let Some(target) = all.iter().find(|p| p.pid == root) else {
        return ToolResult::unsupported(dry, "that process does not exist");
    };
    let order = tree_leaf_first(&all, root);
    let my_uid = host.uid();
    // Ownership first: one foreign process in the tree refuses the whole kill before anything is signalled.
    if my_uid != 0 {
        let foreign = order.iter().filter_map(|pid| all.iter().find(|p| p.pid == *pid)).any(|p| p.uid != my_uid);
        if foreign || target.uid != my_uid {
            return ToolResult::denied(dry, "the process tree is not owned by this user");
        }
    }
    let before = json!({"pids": order, "signal": signal_name});
    if dry {
        return ToolResult::ok(true, before, json!({"signalled": order, "remaining": []}), PLAN_REASON);
    }
    for pid in &order {
        // A process that exited between the listing and the signal is already gone, which is the goal.
        if let Err(errno) = kill(Pid::from_raw(*pid as i32), signal) {
            if errno != nix::errno::Errno::ESRCH {
                return ToolResult::denied(false, "permission was refused").with_before(before);
            }
        }
    }
    let deadline = Instant::now() + host.wait;
    let remaining = loop {
        let left: Vec<u32> = order.iter().copied().filter(|pid| alive(host, *pid)).collect();
        if left.is_empty() || Instant::now() >= deadline {
            break left;
        }
        std::thread::sleep(Duration::from_millis(25));
    };
    let after = json!({"signalled": order, "remaining": remaining});
    if remaining.is_empty() {
        ToolResult::ok(false, before, after, "a signalled process tree cannot be restored")
    } else {
        ToolResult::fail(false, ErrorCode::Partial, "some processes are still running after the signal")
            .with_before(before)
            .with_after(after)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::{call, code, explanation, TestHost};
    use std::fs;

    fn fake_proc(entries: &[(u32, u32, &str, u32)]) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        for (pid, ppid, name, uid) in entries {
            let p = dir.path().join(pid.to_string());
            fs::create_dir_all(p.join("fd")).unwrap();
            fs::write(
                p.join("stat"),
                format!("{pid} ({name}) S {ppid} {pid} {pid} 0 -1 0 0 0 0 0 5 5 0 0 20 0 1 0 1 1 1 0"),
            )
            .unwrap();
            fs::write(p.join("status"), format!("Name:\t{name}\nUid:\t{uid}\t{uid}\t{uid}\t{uid}\n")).unwrap();
            fs::write(p.join("statm"), "10 5 0 0 0 0 0").unwrap();
            fs::write(p.join("cmdline"), format!("{name}\0--flag\0")).unwrap();
        }
        dir
    }

    fn go(t: &TestHost, method: &str, params: &[(&str, &str)], dry: bool) -> ToolResult {
        call(&|c: &Call| handle(&t.host, c), method, params, dry)
    }

    #[test]
    fn list_filters_by_name_pid_and_parent() {
        let dir =
            fake_proc(&[(1, 0, "init", 0), (10, 1, "Node", 1000), (11, 10, "node-child", 1000), (20, 1, "bash", 1000)]);
        let mut t = TestHost::new();
        t.host.proc_root = dir.path().to_path_buf();
        let all = go(&t, "proc.list", &[], false);
        assert_eq!(all.after["processes"].as_array().unwrap().len(), 4);
        let nodes = go(&t, "proc.list", &[("name", "NODE")], false);
        let pids: Vec<i64> =
            nodes.after["processes"].as_array().unwrap().iter().map(|p| p["pid"].as_i64().unwrap()).collect();
        assert_eq!(pids, vec![10, 11]);
        assert_eq!(go(&t, "proc.list", &[("ppid", "10")], false).after["processes"][0]["name"], json!("node-child"));
        assert_eq!(go(&t, "proc.list", &[("pid", "20")], false).after["processes"][0]["cmdline"], json!("bash --flag"));
        assert_eq!(explanation(&go(&t, "proc.list", &[("pid", "abc")], false)), "arguments do not match the schema");
        assert_eq!(explanation(&go(&TestHost::new(), "proc.list", &[], false)), "the process table could not be read");
    }

    #[test]
    fn listeners_join_ports_to_pids_and_names() {
        let dir = fake_proc(&[(10, 1, "node", 1000)]);
        fs::create_dir_all(dir.path().join("net")).unwrap();
        fs::write(
            dir.path().join("net/tcp"),
            "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n   0: 0100007F:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 5555 1 0\n   1: 00000000:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 6666 1 0\n",
        )
        .unwrap();
        std::os::unix::fs::symlink("socket:[5555]", dir.path().join("10/fd/7")).unwrap();
        let mut t = TestHost::new();
        t.host.proc_root = dir.path().to_path_buf();
        let all = go(&t, "proc.listeners", &[], false);
        assert_eq!(
            all.after["listeners"],
            json!([
                {"protocol": "tcp", "address": "127.0.0.1", "port": 3000, "pid": 10, "name": "node"},
                {"protocol": "tcp", "address": "0.0.0.0", "port": 8080, "pid": null, "name": null}
            ])
        );
        assert_eq!(
            go(&t, "proc.listeners", &[("port", "3000")], false).after["listeners"].as_array().unwrap().len(),
            1
        );
        assert_eq!(go(&t, "proc.listeners", &[("pid", "10")], false).after["listeners"][0]["port"], json!(3000));
        assert_eq!(
            explanation(&go(&t, "proc.listeners", &[("port", "70000")], false)),
            "arguments do not match the schema"
        );
    }

    #[test]
    fn the_tree_is_signalled_leaf_first_and_ancestors_are_found() {
        let dir = fake_proc(&[
            (1, 0, "init", 0),
            (10, 1, "a", 1000),
            (11, 10, "b", 1000),
            (12, 11, "c", 1000),
            (13, 10, "d", 1000),
        ]);
        let all = procfs::list(dir.path());
        let order = tree_leaf_first(&all, 10);
        assert_eq!(*order.last().unwrap(), 10);
        assert!(order.iter().position(|p| *p == 12) < order.iter().position(|p| *p == 11));
        assert_eq!(ancestors(&all, 12), HashSet::from([12, 11, 10, 1]));
    }

    #[test]
    fn kill_refuses_init_the_helper_its_parents_foreign_owners_and_missing_pids() {
        let me = std::process::id();
        let uid = nix::unistd::getuid().as_raw();
        let other = uid.wrapping_add(1).max(1);
        let dir = fake_proc(&[
            (1, 0, "init", 0),
            (50, 1, "parent", uid),
            (me, 50, "helper", uid),
            (60, 1, "theirs", other),
            (61, 60, "kid", uid),
        ]);
        let mut t = TestHost::new();
        t.host.proc_root = dir.path().to_path_buf();
        assert_eq!(
            explanation(&go(&t, "proc.kill_tree", &[("pid", "1")], false)),
            "the init process cannot be signalled"
        );
        assert_eq!(
            explanation(&go(&t, "proc.kill_tree", &[("pid", &me.to_string())], false)),
            "refusing to signal the helper or one of its parents"
        );
        assert_eq!(
            explanation(&go(&t, "proc.kill_tree", &[("pid", "50")], false)),
            "refusing to signal the helper or one of its parents"
        );
        assert_eq!(explanation(&go(&t, "proc.kill_tree", &[("pid", "999")], false)), "that process does not exist");
        if uid != 0 {
            assert_eq!(code(&go(&t, "proc.kill_tree", &[("pid", "60")], false)), "E_DENIED");
        }
        assert_eq!(
            explanation(&go(&t, "proc.kill_tree", &[("pid", "61"), ("signal", "STOP")], false)),
            "arguments do not match the schema"
        );
    }

    #[test]
    fn a_dry_run_lists_the_tree_and_signals_nothing() {
        let uid = nix::unistd::getuid().as_raw();
        let dir = fake_proc(&[(1, 0, "init", 0), (70, 1, "srv", uid), (71, 70, "worker", uid)]);
        let mut t = TestHost::new();
        t.host.proc_root = dir.path().to_path_buf();
        let r = go(&t, "proc.kill_tree", &[("pid", "70")], true);
        assert!(r.ok && r.dry_run);
        assert_eq!(r.before["pids"], json!([71, 70]));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_real_process_tree_is_killed_and_reads_back_gone() {
        use std::process::{Command, Stdio};
        let mut shell = Command::new("/bin/sh")
            .args(["-c", "sleep 60 & sleep 60 & wait"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .spawn()
            .unwrap();
        std::thread::sleep(Duration::from_millis(300));
        let mut t = TestHost::new();
        t.host.proc_root = std::path::PathBuf::from("/proc");
        t.host.wait = Duration::from_millis(1500);
        let pid = shell.id().to_string();
        let r = go(&t, "proc.kill_tree", &[("pid", &pid)], false);
        let _ = shell.wait();
        assert!(r.ok, "{r:?}");
        assert!(r.before["pids"].as_array().unwrap().len() >= 3);
        assert_eq!(r.after["remaining"], json!([]));
    }
}
