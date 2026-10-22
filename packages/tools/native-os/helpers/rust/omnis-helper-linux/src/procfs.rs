//! Readers for `/proc` (root injectable for tests). Everything here is plain file parsing.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Clone, Debug, PartialEq)]
pub struct ProcInfo {
    pub pid: u32,
    pub ppid: u32,
    pub name: String,
    pub state: char,
    pub uid: u32,
    /// utime + stime, in clock ticks.
    pub cpu_ticks: u64,
    pub rss_bytes: u64,
    pub cmdline: String,
    pub exe: Option<PathBuf>,
}

/// `pid (comm) S ppid pgrp session tty tpgid flags minflt cminflt majflt cmajflt utime stime ...`
/// `comm` may hold spaces and parentheses, so the split is at the last `)`.
pub fn parse_stat(text: &str) -> Option<(String, char, u32, u64)> {
    let open = text.find('(')?;
    let close = text.rfind(')')?;
    let name = text.get(open + 1..close)?.to_string();
    let rest: Vec<&str> = text.get(close + 1..)?.split_whitespace().collect();
    let state = rest.first()?.chars().next()?;
    let ppid = rest.get(1)?.parse().ok()?;
    let utime: u64 = rest.get(11)?.parse().ok()?;
    let stime: u64 = rest.get(12)?.parse().ok()?;
    Some((name, state, ppid, utime + stime))
}

fn read(root: &Path, relative: &str) -> Option<String> {
    fs::read_to_string(root.join(relative)).ok()
}

pub fn process(root: &Path, pid: u32) -> Option<ProcInfo> {
    let dir = format!("{pid}");
    let (name, state, ppid, cpu_ticks) = parse_stat(&read(root, &format!("{dir}/stat"))?)?;
    let uid = read(root, &format!("{dir}/status"))
        .and_then(|status| {
            status.lines().find_map(|line| line.strip_prefix("Uid:")?.split_whitespace().next()?.parse::<u32>().ok())
        })
        .unwrap_or(u32::MAX);
    let rss_pages: u64 =
        read(root, &format!("{dir}/statm")).and_then(|text| text.split_whitespace().nth(1)?.parse().ok()).unwrap_or(0);
    let cmdline = read(root, &format!("{dir}/cmdline"))
        .map(|text| text.split('\0').filter(|part| !part.is_empty()).collect::<Vec<_>>().join(" "))
        .unwrap_or_default();
    Some(ProcInfo {
        pid,
        ppid,
        name,
        state,
        uid,
        cpu_ticks,
        rss_bytes: rss_pages * 4096,
        cmdline,
        exe: fs::read_link(root.join(&dir).join("exe")).ok(),
    })
}

pub fn list(root: &Path) -> Vec<ProcInfo> {
    let Ok(entries) = fs::read_dir(root) else { return Vec::new() };
    let mut found: Vec<ProcInfo> = entries
        .flatten()
        .filter_map(|entry| entry.file_name().to_str()?.parse::<u32>().ok())
        .filter_map(|pid| process(root, pid))
        .collect();
    found.sort_by_key(|info| info.pid);
    found
}

/// pid -> children, for tree walks.
pub fn children(processes: &[ProcInfo]) -> HashMap<u32, Vec<u32>> {
    let mut map: HashMap<u32, Vec<u32>> = HashMap::new();
    for info in processes {
        map.entry(info.ppid).or_default().push(info.pid);
    }
    map
}

/// `(idle, total)` jiffies for the aggregate line and for each core of `/proc/stat`.
pub type CpuTimes = (u64, u64);

pub fn cpu_times(root: &Path) -> Option<(Vec<CpuTimes>, CpuTimes)> {
    let text = read(root, "stat")?;
    let mut total = None;
    let mut cores = Vec::new();
    for line in text.lines() {
        if !line.starts_with("cpu") {
            continue;
        }
        let mut fields = line.split_whitespace();
        let label = fields.next()?;
        let numbers: Vec<u64> = fields.filter_map(|f| f.parse().ok()).collect();
        if numbers.len() < 4 {
            continue;
        }
        // idle + iowait count as idle; guest time is already inside user/nice.
        let idle = numbers[3] + numbers.get(4).copied().unwrap_or(0);
        let sum: u64 = numbers.iter().take(8).sum();
        if label == "cpu" {
            total = Some((idle, sum));
        } else {
            cores.push((idle, sum));
        }
    }
    Some((cores, total?))
}

pub fn busy_percent(before: (u64, u64), after: (u64, u64)) -> i64 {
    let total = after.1.saturating_sub(before.1);
    if total == 0 {
        return 0;
    }
    let idle = after.0.saturating_sub(before.0).min(total);
    (((total - idle) as f64 * 100.0 / total as f64).round() as i64).clamp(0, 100)
}

#[derive(Debug, PartialEq)]
pub struct Memory {
    pub used: u64,
    pub cached: u64,
    pub free: u64,
}

pub fn memory(root: &Path) -> Option<Memory> {
    let text = read(root, "meminfo")?;
    let kib = |key: &str| -> Option<u64> {
        text.lines()
            .find_map(|line| line.strip_prefix(key)?.trim().strip_suffix("kB")?.trim().parse::<u64>().ok())
            .map(|n| n * 1024)
    };
    let total = kib("MemTotal:")?;
    let available = kib("MemAvailable:").or_else(|| Some(kib("MemFree:")? + kib("Cached:")?))?;
    Some(Memory {
        used: total.saturating_sub(available),
        cached: kib("Cached:").unwrap_or(0) + kib("Buffers:").unwrap_or(0) + kib("SReclaimable:").unwrap_or(0),
        free: kib("MemFree:")?,
    })
}

/// Sectors (read, written) summed over whole disks only (partitions and loop devices would double count).
pub fn disk_sectors(root: &Path) -> Option<(u64, u64)> {
    let text = read(root, "diskstats")?;
    let mut totals = (0u64, 0u64);
    for line in text.lines() {
        let f: Vec<&str> = line.split_whitespace().collect();
        let (Some(name), Some(read_sectors), Some(written)) = (f.get(2), f.get(5), f.get(9)) else { continue };
        if !is_whole_disk(name) {
            continue;
        }
        totals.0 += read_sectors.parse::<u64>().unwrap_or(0);
        totals.1 += written.parse::<u64>().unwrap_or(0);
    }
    Some(totals)
}

pub fn is_whole_disk(name: &str) -> bool {
    let digits_end = |s: &str| s.chars().all(|c| c.is_ascii_digit()) && !s.is_empty();
    if let Some(rest) = name.strip_prefix("nvme") {
        // nvme0n1 is a disk, nvme0n1p1 a partition.
        return rest.split_once('n').is_some_and(|(c, n)| digits_end(c) && digits_end(n));
    }
    if let Some(rest) = name.strip_prefix("mmcblk") {
        return digits_end(rest);
    }
    for prefix in ["sd", "vd", "xvd", "hd"] {
        if let Some(rest) = name.strip_prefix(prefix) {
            return !rest.is_empty() && rest.chars().all(|c| c.is_ascii_lowercase());
        }
    }
    false
}

/// Listening TCP sockets: `(port, address text, inode)` from `/proc/net/tcp` and `tcp6`.
pub fn tcp_listeners(root: &Path) -> Vec<(u16, String, u64)> {
    let mut out = Vec::new();
    for (file, v6) in [("net/tcp", false), ("net/tcp6", true)] {
        let Some(text) = read(root, file) else { continue };
        for line in text.lines().skip(1) {
            let f: Vec<&str> = line.split_whitespace().collect();
            // sl local_address rem_address st ... inode
            if f.get(3) != Some(&"0A") {
                continue;
            }
            let Some((addr_hex, port_hex)) = f.get(1).and_then(|l| l.split_once(':')) else { continue };
            let (Ok(port), Some(inode)) =
                (u16::from_str_radix(port_hex, 16), f.get(9).and_then(|i| i.parse::<u64>().ok()))
            else {
                continue;
            };
            if inode == 0 {
                continue;
            }
            out.push((port, hex_address(addr_hex, v6), inode));
        }
    }
    out
}

fn hex_address(hex: &str, v6: bool) -> String {
    let bytes: Vec<u8> =
        (0..hex.len() / 2).filter_map(|i| u8::from_str_radix(&hex[i * 2..i * 2 + 2], 16).ok()).collect();
    if !v6 && bytes.len() == 4 {
        // /proc prints the 32-bit address in host (little-endian) byte order.
        return format!("{}.{}.{}.{}", bytes[3], bytes[2], bytes[1], bytes[0]);
    }
    if v6 && bytes.len() == 16 {
        let mut groups = [0u16; 8];
        for (i, group) in groups.iter_mut().enumerate() {
            // Four little-endian 32-bit words.
            let word = &bytes[(i / 2) * 4..(i / 2) * 4 + 4];
            let le = [word[3], word[2], word[1], word[0]];
            *group = u16::from_be_bytes([le[(i % 2) * 2], le[(i % 2) * 2 + 1]]);
        }
        return std::net::Ipv6Addr::from(groups).to_string();
    }
    hex.to_string()
}

/// socket inode -> pid, from `/proc/<pid>/fd/*` links like `socket:[12345]`.
pub fn socket_owners(root: &Path) -> HashMap<u64, u32> {
    let mut owners = HashMap::new();
    let Ok(entries) = fs::read_dir(root) else { return owners };
    for entry in entries.flatten() {
        let Some(pid) = entry.file_name().to_str().and_then(|n| n.parse::<u32>().ok()) else { continue };
        let Ok(fds) = fs::read_dir(entry.path().join("fd")) else { continue };
        for fd in fds.flatten() {
            let Ok(target) = fs::read_link(fd.path()) else { continue };
            let Some(inode) =
                target.to_str().and_then(|t| t.strip_prefix("socket:[")?.strip_suffix(']')?.parse::<u64>().ok())
            else {
                continue;
            };
            owners.entry(inode).or_insert(pid);
        }
    }
    owners
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stat_parsing_survives_odd_names() {
        let line = "42 (my (weird) app) S 7 42 42 0 -1 4194560 100 0 0 0 150 50 0 0 20 0 1 0 100 1000000 500 0";
        assert_eq!(parse_stat(line), Some(("my (weird) app".to_string(), 'S', 7, 200)));
        assert_eq!(parse_stat("garbage"), None);
    }

    #[test]
    fn cpu_memory_and_disks_parse() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::write(
            root.join("stat"),
            "cpu  100 0 100 700 100 0 0 0 0 0\ncpu0 50 0 50 350 50 0 0 0 0 0\ncpu1 50 0 50 350 50 0 0 0 0 0\nintr 1\n",
        )
        .unwrap();
        let (cores, total) = cpu_times(root).unwrap();
        assert_eq!((cores.len(), total), (2, (800, 1000)));
        assert_eq!(busy_percent((800, 1000), (900, 1200)), 50);
        assert_eq!(busy_percent((1, 1), (1, 1)), 0);
        fs::write(root.join("meminfo"), "MemTotal: 8000 kB\nMemFree: 1000 kB\nMemAvailable: 5000 kB\nBuffers: 100 kB\nCached: 2000 kB\nSReclaimable: 200 kB\n").unwrap();
        assert_eq!(memory(root), Some(Memory { used: 3000 * 1024, cached: 2300 * 1024, free: 1000 * 1024 }));
        fs::write(
            root.join("diskstats"),
            "   8       0 sda 1 0 100 0 1 0 200 0 0 0 0\n   8       1 sda1 1 0 50 0 1 0 50 0 0 0 0\n 259       0 nvme0n1 1 0 10 0 1 0 20 0 0 0 0\n 259       1 nvme0n1p1 1 0 5 0 1 0 5 0 0 0 0\n   7       0 loop0 1 0 9 0 1 0 9 0 0 0 0\n",
        )
        .unwrap();
        assert_eq!(disk_sectors(root), Some((110, 220)));
        assert!(is_whole_disk("mmcblk0") && !is_whole_disk("mmcblk0p1") && !is_whole_disk("dm-0"));
    }

    #[test]
    fn tcp_table_and_socket_owners_map_ports_to_pids() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::create_dir_all(root.join("net")).unwrap();
        fs::write(
            root.join("net/tcp"),
            "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n   0: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 5555 1 0\n   1: 0100007F:0050 0100007F:9999 01 00000000:00000000 00:00000000 00000000  1000        0 6666 1 0\n",
        )
        .unwrap();
        fs::write(
            root.join("net/tcp6"),
            "  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n   0: 00000000000000000000000001000000:0BB8 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 7777 1 0\n",
        )
        .unwrap();
        assert_eq!(tcp_listeners(root), vec![(8080, "127.0.0.1".to_string(), 5555), (3000, "::1".to_string(), 7777)]);
        fs::create_dir_all(root.join("321/fd")).unwrap();
        std::os::unix::fs::symlink("socket:[5555]", root.join("321/fd/3")).unwrap();
        assert_eq!(socket_owners(root).get(&5555), Some(&321));
    }

    #[test]
    fn process_listing_reads_stat_status_statm_and_cmdline() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::create_dir_all(root.join("10")).unwrap();
        fs::write(root.join("10/stat"), "10 (node) S 1 10 10 0 -1 0 0 0 0 0 30 10 0 0 20 0 1 0 1 1 1 0").unwrap();
        fs::write(root.join("10/status"), "Name:\tnode\nUid:\t1000\t1000\t1000\t1000\n").unwrap();
        fs::write(root.join("10/statm"), "1000 250 0 0 0 0 0").unwrap();
        fs::write(root.join("10/cmdline"), "node\0server.js\0--port\x003000\0").unwrap();
        fs::create_dir_all(root.join("self-not-a-pid")).unwrap();
        let all = list(root);
        assert_eq!(all.len(), 1);
        let p = &all[0];
        assert_eq!((p.pid, p.ppid, p.uid, p.cpu_ticks, p.rss_bytes), (10, 1, 1000, 40, 250 * 4096));
        assert_eq!(p.cmdline, "node server.js --port 3000");
        assert_eq!(children(&all).get(&1), Some(&vec![10]));
    }
}
