//! proc.list, proc.listeners, proc.kill_tree: the helper methods of ADR-0010 that replace `ps` and
//! `lsof` for the dev tools. Reads are a Toolhelp snapshot and `GetExtendedTcpTable`; the kill is
//! `TerminateProcess`, children before parents. All of it sits behind `ProcessApi`.
//!
//! Differences from the Linux helper, all reported honestly: Windows has no uid or process state
//! letter (`uid` is null, `state` is `R`), `cmdline` is the image path, and every signal name ends
//! in `TerminateProcess`, so only `TERM` and `KILL` are accepted.

use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant};

use omnis_helper_proto::{Call, ErrorCode, ToolResult};
use serde_json::{json, Value};

use crate::common::{schema, PLAN_REASON, READ_REASON};
use crate::host::{Host, ProcRow, TerminateError};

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

fn row(info: &ProcRow) -> Value {
    json!({
        "pid": info.pid,
        "ppid": info.ppid,
        "name": info.name,
        "state": "R",
        "uid": null,
        "rss_bytes": info.rss_bytes,
        // Linux reports clock ticks at 100 Hz; 100 ns units divided by 100 000 are the same unit.
        "cpu_ticks": info.cpu_100ns / 100_000,
        "cmdline": info.path.chars().take(512).collect::<String>(),
        // Windows has no uid: this flag (the process runs under this user's account) is the ownership test.
        "owned": info.owned,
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
    let all = match host.procs.list() {
        Ok(all) if !all.is_empty() => all,
        _ => return ToolResult::unsupported(dry, "the process table could not be read"),
    };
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
    let Ok(sockets) = host.procs.listeners() else {
        return ToolResult::unsupported(dry, "the TCP table could not be read");
    };
    let names: HashMap<u32, String> =
        host.procs.list().unwrap_or_default().into_iter().map(|p| (p.pid, p.name)).collect();
    let mut rows: Vec<(u16, Value)> = sockets
        .into_iter()
        .filter(|l| port.is_none_or(|n| u32::from(l.port) == n))
        .filter(|l| pid.is_none_or(|n| l.pid == n))
        .map(|l| {
            let owner = (l.pid != 0).then_some(l.pid);
            let name = owner.and_then(|o| names.get(&o).cloned());
            (l.port, json!({"protocol": "tcp", "address": l.address, "port": l.port, "pid": owner, "name": name}))
        })
        .collect();
    rows.sort_by_key(|(p, _)| *p);
    ToolResult::read(dry, json!({"listeners": rows.into_iter().map(|(_, v)| v).collect::<Vec<_>>()}), READ_REASON)
}

/// `root` and all its descendants, children before parents.
pub fn tree_leaf_first(all: &[ProcRow], root: u32) -> Vec<u32> {
    let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
    for p in all {
        if p.pid != p.ppid {
            children.entry(p.ppid).or_default().push(p.pid);
        }
    }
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

fn ancestors(all: &[ProcRow], mut pid: u32) -> HashSet<u32> {
    let mut found = HashSet::new();
    while let Some(info) = all.iter().find(|p| p.pid == pid) {
        if !found.insert(pid) || info.ppid == 0 {
            break;
        }
        pid = info.ppid;
    }
    found
}

/// Processes the helper must never end: the idle process, System, and anything it descends from.
fn protected(pid: u32) -> bool {
    pid <= 4
}

fn kill_tree(host: &Host, call: &Call) -> ToolResult {
    let dry = call.dry_run;
    let Ok(Some(root)) = pid_param(call, "pid") else { return schema(dry) };
    let signal_name = call.params.str("signal").unwrap_or("TERM");
    if !["TERM", "KILL", "INT", "HUP"].contains(&signal_name) {
        return schema(dry);
    }
    if signal_name == "INT" || signal_name == "HUP" {
        return ToolResult::unsupported(dry, "Windows has no INT or HUP; a process tree is ended with TERM or KILL");
    }
    if protected(root) {
        return ToolResult::denied(dry, "the System process cannot be ended");
    }
    let Ok(all) = host.procs.list() else {
        return ToolResult::unsupported(dry, "the process table could not be read");
    };
    let me = host.procs.self_pid();
    // Never take down the helper, or anything above it (the server, the harness, the shell).
    if ancestors(&all, me).contains(&root) {
        return ToolResult::denied(dry, "refusing to end the helper or one of its parents");
    }
    let Some(target) = all.iter().find(|p| p.pid == root) else {
        return ToolResult::unsupported(dry, "that process does not exist");
    };
    let order = tree_leaf_first(&all, root);
    // Ownership first: one foreign process in the tree refuses the whole kill before anything is ended.
    let foreign = order.iter().filter_map(|pid| all.iter().find(|p| p.pid == *pid)).any(|p| !p.owned);
    if foreign || !target.owned {
        return ToolResult::denied(dry, "the process tree is not owned by this user");
    }
    let before = json!({"pids": order, "signal": signal_name});
    if dry {
        return ToolResult::ok(true, before, json!({"signalled": order, "remaining": []}), PLAN_REASON);
    }
    for pid in &order {
        // A process that exited between the listing and the call is already gone, which is the goal.
        match host.procs.terminate(*pid) {
            Ok(()) | Err(TerminateError::Gone) => {}
            Err(TerminateError::Denied) => {
                return ToolResult::denied(false, "permission was refused").with_before(before);
            }
            Err(TerminateError::Failed) => {
                return ToolResult::fail(false, ErrorCode::Partial, "a process in the tree could not be ended")
                    .with_before(before);
            }
        }
    }
    let deadline = Instant::now() + host.wait;
    let remaining = loop {
        let left: Vec<u32> = order.iter().copied().filter(|pid| host.procs.alive(*pid)).collect();
        if left.is_empty() || Instant::now() >= deadline {
            break left;
        }
        std::thread::sleep(Duration::from_millis(25));
    };
    let after = json!({"signalled": order, "remaining": remaining});
    if remaining.is_empty() {
        ToolResult::ok(false, before, after, "an ended process tree cannot be restored")
    } else {
        ToolResult::fail(false, ErrorCode::Partial, "some processes are still running after the call")
            .with_before(before)
            .with_after(after)
    }
}
