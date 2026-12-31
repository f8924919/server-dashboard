-- 手元の開発用の架空のデータ。pnpm dev:seed で、ローカルの D1 に入れる。
-- 時刻は入れた瞬間からの相対で決める(Online、Stale、未受信がそろうように)。
DELETE FROM metrics;
DELETE FROM image_checks;
DELETE FROM manifest_platforms;
DELETE FROM image_tags;
DELETE FROM snapshots;
DELETE FROM servers;

INSERT INTO servers (id, display_name, access_client_id, enabled, created_at) VALUES
  ('dev-ubuntu', 'ubuntu-home', 'dev-ubuntu.access', 1, '2026-12-01T00:00:00Z'),
  ('dev-alma', 'alma-lab', 'dev-alma.access', 1, '2026-12-01T00:00:00Z'),
  ('dev-vps', 'oracle-vps', 'dev-vps.access', 1, '2026-12-01T00:00:00Z'),
  ('dev-new', 'new-server', 'dev-new.access', 1, '2026-12-17T00:00:00Z'),
  ('dev-off', 'retired', 'dev-off.access', 0, '2026-11-01T00:00:00Z');
UPDATE servers SET notify = 'no_stale' WHERE id = 'dev-vps';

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

-- パッケージ: ubuntu は更新あり(セキュリティを含む)、alma は 0 件だが情報が古い、
-- vps は今回取得失敗で前回の値あり。new は未受信、off は無効。
UPDATE snapshots SET packages_state = 'ok', packages_ok_at = received_at,
  packages = json_object('manager', 'apt', 'checked_at', strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-5 hours'),
    'upgradable', json('[
      {"name":"openssl","current":"3.0.13-0ubuntu3.4","candidate":"3.0.13-0ubuntu3.5","security":true},
      {"name":"libssl3t64","current":"3.0.13-0ubuntu3.4","candidate":"3.0.13-0ubuntu3.5","security":true},
      {"name":"curl","current":"8.5.0-2ubuntu10.5","candidate":"8.5.0-2ubuntu10.6","security":false},
      {"name":"tzdata","current":"2024a-3ubuntu1.1","candidate":"2025b-0ubuntu0.24.04","security":false},
      {"name":"vim-common","current":"2:9.1.0016-1ubuntu7.4","candidate":"2:9.1.0016-1ubuntu7.5","security":null}
    ]'))
  WHERE server_id = 'dev-ubuntu';
UPDATE snapshots SET packages_state = 'ok', packages_ok_at = received_at,
  packages = json_object('manager', 'dnf', 'checked_at', strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-3 days'), 'upgradable', json('[]'))
  WHERE server_id = 'dev-alma';
UPDATE snapshots SET packages_state = 'failed', packages_ok_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-2 hours'),
  packages = json_object('manager', 'dnf', 'checked_at', strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-9 hours'),
    'upgradable', json('[{"name":"kernel-uek.x86_64","current":"5.15.0-302.167.6.el9uek","candidate":"5.15.0-305.176.4.el9uek","security":true}]')),
  errors = '[{"source":"reboot","message":"needs-restarting の結果を判定できない(終了コード 1): Error: Cache-only enabled"},{"source":"dnf","message":"dnf check-update が 60 秒で終わらなかった"},{"source":"systemd","message":"systemctl が終了コード 1: Failed to connect to bus"}]'
  WHERE server_id = 'dev-vps';

-- コンテナ: ubuntu と vps は docker、alma は Podman(未対応)。
UPDATE snapshots SET containers_state = 'ok', containers_ok_at = received_at,
  containers = json('{"runtime":"docker","supported":true,"items":[
    {"name":"app-web-1","compose_project":"app","compose_service":"web","image":"ghcr.io/example/app:1.4","image_id":"sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","repo_digests":["ghcr.io/example/app@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"],"state":"running","started_at":"2026-12-10T08:00:00.123456789Z","health":"unhealthy","restart_count":3},
    {"name":"app-db-1","compose_project":"app","compose_service":"db","image":"postgres:16","image_id":"sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc","repo_digests":["postgres@sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd"],"state":"running","started_at":"2026-12-10T08:00:00Z","health":"healthy","restart_count":0},
    {"name":"media-jellyfin-1","compose_project":"media","compose_service":"jellyfin","image":"lscr.io/linuxserver/jellyfin","image_id":"sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee","repo_digests":["lscr.io/linuxserver/jellyfin@sha256:ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"],"state":"exited","started_at":"2026-12-01T00:00:00Z","health":"unhealthy","restart_count":0},
    {"name":"scratch","compose_project":null,"compose_service":null,"image":"mytool","image_id":"sha256:1111111111111111111111111111111111111111111111111111111111111111","repo_digests":[],"state":"created","started_at":null}
  ]}')
  WHERE server_id IN ('dev-ubuntu', 'dev-vps');
UPDATE snapshots SET containers_state = 'ok', containers_ok_at = received_at,
  containers = json('{"runtime":"podman","supported":false,"items":[]}')
  WHERE server_id = 'dev-alma';

-- 失敗した systemd の unit: ubuntu は 2 つ(1 つは unit ファイルなし)、alma は無し、vps は取得失敗。
-- コンテナの一部は、0.1.0 のエージェントと同じく health と restart_count が無い。
UPDATE snapshots SET systemd_state = 'ok', systemd_ok_at = received_at,
  systemd = json('{"failed":[{"unit":"backup.service","load":"loaded","description":"Nightly backup"},{"unit":"old-job.service","load":"not-found","description":"old-job.service"}]}')
  WHERE server_id = 'dev-ubuntu';
UPDATE snapshots SET systemd_state = 'ok', systemd_ok_at = received_at, systemd = json('{"failed":[]}')
  WHERE server_id = 'dev-alma';
UPDATE snapshots SET systemd_state = 'failed' WHERE server_id = 'dev-vps';

-- コンテナの更新の判定(Cron が書く表)。app:1.4 は更新あり、postgres は最新、jellyfin は前回の確認が失敗。
INSERT INTO image_checks (ref, arch, head_digest, head_at, platform_digest, platform_of, config_digest, checked_at, error, seen_at) VALUES
  ('ghcr.io/example/app:1.4', 'amd64', 'sha256:2222222222222222222222222222222222222222222222222222222222222222', strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-20 minutes'), 'sha256:3333333333333333333333333333333333333333333333333333333333333333', 'sha256:2222222222222222222222222222222222222222222222222222222222222222', NULL, strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-20 minutes'), NULL, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('docker.io/library/postgres:16', 'amd64', 'sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd', strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-20 minutes'), NULL, NULL, NULL, strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-20 minutes'), NULL, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('lscr.io/linuxserver/jellyfin:latest', 'amd64', 'sha256:ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff', strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-30 hours'), NULL, NULL, NULL, strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-20 minutes'), 'rate_limited', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
INSERT INTO manifest_platforms (repo, digest, arch, status, platform_digest, fetched_at, seen_at) VALUES
  ('ghcr.io/example/app', 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'amd64', 'ok', 'sha256:4444444444444444444444444444444444444444444444444444444444444444', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));

-- 新しい版のタグ(Cron が書く表)。app:1.4 は更新ありで、さらに 1.6 がある。
-- auth の server は今のタグが最新で新しい版があり、ldap はまだ確かめられていない。
UPDATE snapshots SET containers = json_insert(containers,
    '$.items[#]', json('{"name":"auth-server-1","compose_project":"auth","compose_service":"server","image":"ghcr.io/example/auth:2026.11.0","image_id":"sha256:5555555555555555555555555555555555555555555555555555555555555555","repo_digests":["ghcr.io/example/auth@sha256:6666666666666666666666666666666666666666666666666666666666666666"],"state":"running","started_at":"2026-12-10T08:00:00Z","health":"healthy","restart_count":0}'),
    '$.items[#]', json('{"name":"auth-ldap-1","compose_project":"auth","compose_service":"ldap","image":"ghcr.io/example/ldap:2026.11.0","image_id":"sha256:7777777777777777777777777777777777777777777777777777777777777777","repo_digests":["ghcr.io/example/ldap@sha256:8888888888888888888888888888888888888888888888888888888888888888"],"state":"running","started_at":"2026-12-10T08:00:00Z","health":"healthy","restart_count":0}'))
  WHERE server_id = 'dev-ubuntu';
INSERT INTO image_checks (ref, arch, head_digest, head_at, checked_at, seen_at)
  SELECT column1, 'amd64', column2, strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-20 minutes'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-20 minutes'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM (VALUES ('ghcr.io/example/auth:2026.11.0', 'sha256:6666666666666666666666666666666666666666666666666666666666666666'),
    ('ghcr.io/example/ldap:2026.11.0', 'sha256:8888888888888888888888888888888888888888888888888888888888888888'));
INSERT INTO image_tags (ref, newer, comparable, cursor, ok_at, checked_at, error) VALUES
  ('ghcr.io/example/app:1.4', '1.6', 1, 'main', NULL, strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-5 hours'), 'incomplete'),
  ('ghcr.io/example/auth:2026.11.0', '2026.11.1', 1, NULL, strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-5 hours'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-5 hours'), NULL),
  ('ghcr.io/example/ldap:2026.11.0', NULL, 0, NULL, NULL, strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-5 hours'), 'rate_limited');

-- エージェントの最新のリリース(Cron が書く表)。どのサーバーも 0.1.0 なので「→ 0.1.1」が出る。
DELETE FROM agent_release;
INSERT INTO agent_release (id, version, published_at, ok_at, checked_at, error) VALUES
  (1, '0.1.1', strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-2 days'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-3 hours'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-3 hours'), NULL);

-- 0.2.0 で足した項目。ubuntu はすべてあり(時計が 3 分遅れ、inode が不足、エラーが増加)、alma は接続元を送らない設定で、
-- vps はログインとネットワークの取得に失敗(前回の値はログインだけ)。IP アドレスは文書用のもの。
UPDATE snapshots SET agent_version = '0.2.0', clock_synced = 0, collected_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-4 minutes', '-10 seconds'),
  swap_total_bytes = 4294963200, swap_used_bytes = 1060864, auto_updates = '{"mode":"apply","scope":"security"}',
  disks = '[{"mount":"/","total_bytes":107374182400,"used_bytes":51539607552,"inodes_total":6553600,"inodes_used":6225920},{"mount":"/boot/efi","total_bytes":1118806016,"used_bytes":6400000,"inodes_total":null,"inodes_used":null},{"mount":"/srv","total_bytes":2000398934016,"used_bytes":1700339093913,"inodes_total":122101760,"inodes_used":913920}]',
  logins_state = 'ok', logins_ok_at = received_at,
  logins = json_object('from_included', json('true'), 'items', json_array(
    json_object('user', 'alice', 'at', strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-2 hours'), 'tty', 'pts/0', 'from', '192.0.2.10'),
    json_object('user', 'bob', 'at', strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-3 days'), 'tty', 'tty1', 'from', NULL))),
  network_state = 'ok', network_ok_at = received_at,
  network = '{"uptime_sec":2764800,"interfaces":[{"name":"enp1s0","state":"up","addresses":["192.0.2.21/24","2001:db8::21/64"],"rx_bytes":987654321,"tx_bytes":123456789,"rx_errors":12,"tx_errors":0,"rx_dropped":33,"tx_dropped":0,"rx_bytes_per_sec":48211.5,"tx_bytes_per_sec":1310720,"errors_delta":4},{"name":"wlp2s0","state":"down","addresses":[],"rx_bytes":0,"tx_bytes":0,"rx_errors":0,"tx_errors":0,"rx_dropped":0,"tx_dropped":0,"rx_bytes_per_sec":null,"tx_bytes_per_sec":null,"errors_delta":null}]}'
  WHERE server_id = 'dev-ubuntu';
UPDATE snapshots SET agent_version = '0.2.0', clock_synced = 1, swap_total_bytes = 0, swap_used_bytes = 0, auto_updates = '{"mode":"off","scope":null}',
  logins_state = 'ok', logins_ok_at = received_at,
  logins = json_object('from_included', json('false'), 'items', json_array(
    json_object('user', 'carol', 'at', strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-1 days'), 'tty', 'pts/1', 'from', NULL))),
  network_state = 'ok', network_ok_at = received_at, network = '{"uptime_sec":259200,"interfaces":[]}'
  WHERE server_id = 'dev-alma';
UPDATE snapshots SET logins_state = 'failed', logins_ok_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-2 hours'),
  logins = '{"from_included":true,"items":[]}', network_state = 'failed',
  errors = json_insert(errors, '$[#]', json('{"source":"network","message":"IP アドレスを読めない: address family not supported by protocol"}'))
  WHERE server_id = 'dev-vps';

-- 0.3.0 で足した、待ち受けているポート。ubuntu はすべての種類、alma は UDP だけ取れず 0 件、vps は取得に失敗(前回の値あり)。
UPDATE snapshots SET listeners_state = 'ok', listeners_ok_at = received_at,
  listeners = json_object('items', json_array(
    json_object('protocol', 'tcp', 'port', 22, 'addresses', json_array('0.0.0.0', '::'), 'unit', 'ssh.service', 'container', NULL),
    json_object('protocol', 'tcp', 'port', 5432, 'addresses', json_array('127.0.0.1', '::1'), 'unit', 'postgresql.service', 'container', NULL),
    json_object('protocol', 'tcp', 'port', 8080, 'addresses', json_array('0.0.0.0', '::'), 'unit', 'docker.service', 'container', 'app-web-1'),
    json_object('protocol', 'tcp', 'port', 9100, 'addresses', json_array('192.0.2.21', '2001:db8::21', '127.0.0.1'), 'unit', 'session-5.scope', 'container', NULL),
    json_object('protocol', 'tcp', 'port', 9443, 'addresses', json_array('::'), 'unit', 'docker-0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef.scope', 'container', NULL),
    json_object('protocol', 'udp', 'port', 41641, 'addresses', json_array('0.0.0.0'), 'unit', 'tailscaled.service', 'container', NULL),
    json_object('protocol', 'udp', 'port', 53, 'addresses', json_array('127.0.0.53'), 'unit', 'systemd-resolved.service', 'container', NULL),
    json_object('protocol', 'tcp', 'port', 2049, 'addresses', json_array('0.0.0.0'), 'unit', NULL, 'container', NULL)))
  WHERE server_id = 'dev-ubuntu';
UPDATE snapshots SET listeners_state = 'ok', listeners_ok_at = received_at, listeners = '{"items":[]}',
  errors = json_insert(errors, '$[#]', json('{"source":"listeners","message":"udp の待ち受けを読めない: no such file or directory"}'))
  WHERE server_id = 'dev-alma';
UPDATE snapshots SET listeners_state = 'failed', listeners_ok_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-2 hours'),
  listeners = '{"items":[{"protocol":"tcp","port":22,"addresses":["0.0.0.0","::"],"unit":"sshd.service","container":null}]}',
  errors = json_insert(errors, '$[#]', json('{"source":"listeners","message":"tcp の待ち受けを読めない: address family not supported by protocol"}'))
  WHERE server_id = 'dev-vps';

-- 一部だけ取れなかった状態。dev-ubuntu は、コンテナ 1 個の詳細と、apt の 1 行と、前の wtmp を読めなかった。
UPDATE snapshots SET
  containers = json_insert(containers, '$.items[#]', json('{"name":"auth-worker-1","compose_project":"auth","compose_service":"worker","image":"ghcr.io/example/auth:2026.11.0","image_id":"sha256:5555555555555555555555555555555555555555555555555555555555555555","repo_digests":[],"state":"running","started_at":null,"health":"unhealthy","incomplete":true}')),
  errors = json_insert(errors,
    '$[#]', json('{"source":"docker","message":"コンテナの詳細を取れない: context deadline exceeded(締め切りまでに応答が無かった)(コンテナ 1 件: auth-worker-1)"}'),
    '$[#]', json('{"source":"apt","message":"apt list の 1 行を読めないので飛ばした: 例の行"}'),
    '$[#]', json('{"source":"logins","message":"回転した wtmp を読めない: permission denied"}'))
  WHERE server_id = 'dev-ubuntu';

-- ZFS のあるサーバー(0.5.0)。1 つは DEGRADED で、使用率は 90% を超える。
INSERT INTO servers (id, display_name, access_client_id, enabled, created_at) VALUES
  ('dev-nas', 'nas-home', 'dev-nas.access', 1, '2026-12-31T00:00:00Z');
INSERT INTO snapshots (server_id, received_at, collected_at, schema_version, agent_version, hostname, os, kernel, arch,
  uptime_sec, reboot_required, cpu_percent, load1, load5, load15, mem_total_bytes, mem_used_bytes, disks, errors,
  zfs_pools_state, zfs_pools, zfs_pools_ok_at) VALUES
  ('dev-nas', strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-2 minutes'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-2 minutes'),
    1, '0.5.0', 'nas-home', 'TrueNAS 25.10.8', '6.12.33-production+truenas', 'amd64',
    864000, NULL, 3.1, 0.5, 0.4, 0.3, 68719476736, 21474836480,
    '[{"mount":"/","total_bytes":466400000000,"used_bytes":28400000000},{"mount":"/mnt/tank","total_bytes":15920000000000,"used_bytes":14646400000000}]',
    '[]', 'ok', '{"items":[{"name":"boot-pool","state":"ONLINE"},{"name":"tank","state":"DEGRADED"}]}', strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-2 minutes'));
