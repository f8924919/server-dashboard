-- 手元の開発用の架空のデータ。pnpm dev:seed で、ローカルの D1 に入れる。
-- 時刻は入れた瞬間からの相対で決める(Online、Stale、未受信がそろうように)。
DELETE FROM metrics;
DELETE FROM snapshots;
DELETE FROM servers;

INSERT INTO servers (id, display_name, access_client_id, enabled, created_at) VALUES
  ('dev-ubuntu', 'ubuntu-home', 'dev-ubuntu.access', 1, '2026-12-01T00:00:00Z'),
  ('dev-alma', 'alma-lab', 'dev-alma.access', 1, '2026-12-01T00:00:00Z'),
  ('dev-vps', 'oracle-vps', 'dev-vps.access', 1, '2026-12-01T00:00:00Z'),
  ('dev-new', 'new-server', 'dev-new.access', 1, '2026-12-17T00:00:00Z'),
  ('dev-off', 'retired', 'dev-off.access', 0, '2026-11-01T00:00:00Z');

INSERT INTO snapshots (server_id, received_at, collected_at, schema_version, agent_version, hostname, os, kernel, arch,
  uptime_sec, reboot_required, cpu_percent, load1, load5, load15, mem_total_bytes, mem_used_bytes, disks, errors) VALUES
  ('dev-ubuntu', strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 minutes'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-1 minutes'),
    1, '0.1.0', 'ubuntu-home', 'Ubuntu 24.04.1 LTS', '6.8.0-49-generic', 'amd64',
    2764800, 1, 12.5, 0.31, 0.42, 0.40, 8589934592, 5239606476,
    '[{"mount":"/","total_bytes":107374182400,"used_bytes":51539607552},{"mount":"/srv","total_bytes":2000398934016,"used_bytes":1700339093913}]',
    '[]'),
  ('dev-alma', strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-3 minutes'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-3 minutes'),
    1, '0.1.0', 'alma-lab', 'AlmaLinux 9.5 (Teal Serval)', '5.14.0-503.11.1.el9_5.x86_64', 'amd64',
    259200, 0, 0.7, 0.11, 0.20, 0.18, 20636213248, 1663770624,
    '[{"mount":"/","total_bytes":243764559872,"used_bytes":17210200064},{"mount":"/boot","total_bytes":1006632960,"used_bytes":679235584},{"mount":"/boot/efi","total_bytes":627875840,"used_bytes":8015872}]',
    '[]'),
  ('dev-vps', strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-47 minutes'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-47 minutes'),
    1, '0.1.0', 'oracle-vps', 'Oracle Linux Server 9.5', '5.15.0-302.167.6.el9uek.x86_64', 'amd64',
    1209600, NULL, 35.2, 1.20, 0.95, 0.80, 1023410176, 812646400,
    '[{"mount":"/","total_bytes":47244640256,"used_bytes":30064771072}]',
    '[{"source":"reboot","message":"needs-restarting の結果を判定できない(終了コード 1): Error: Cache-only enabled"}]'),
  ('dev-off', strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 minutes'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-1 minutes'),
    1, '0.1.0', 'retired', 'Debian 12', '6.1.0', 'amd64', 1, 0, 1, 0, 0, 0, 1, 1, '[]', '[]');
