"""systemd-test.sh の試し用の unit。待ち受けと、一覧に出てはいけない接続を作り、そのまま待つ。"""

import signal
import socket
import subprocess


def tcp(family, address, port, v6only=False):
    s = socket.socket(family, socket.SOCK_STREAM)
    if v6only:
        s.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 1)
    s.bind((address, port))
    s.listen()
    return s


keep = [
    tcp(socket.AF_INET, "0.0.0.0", 18080),
    tcp(socket.AF_INET6, "::", 18080, v6only=True),
    # IPv6 の socket で IPv4 のループバックを待ち受ける(IPv4 に直して出るはず)。
    tcp(socket.AF_INET6, "::ffff:127.0.0.1", 18081),
]
udp = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
udp.bind(("127.0.0.1", 18080))

# 出てはいけないもの: つないだ側の TCP と、相手を決めた UDP(どちらも手元のポートは 18090)。
client = socket.create_connection(("127.0.0.1", 18080), source_address=("127.0.0.1", 18090))
connected = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
connected.bind(("127.0.0.1", 18090))
connected.connect(("127.0.0.1", 18080))

subprocess.run(["systemd-notify", "--ready"], check=True)
signal.pause()
