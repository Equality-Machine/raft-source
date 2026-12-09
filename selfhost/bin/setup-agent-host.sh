#!/usr/bin/env bash
# Run once as root on the box that hosts Raft (dell3), so the box can also be
# the efflora Server's Computer: the machine its agents run on
# (selfhost/README.md「在 dell3 上跑 Agent」).
#
# Agents get a full shell as the Computer's OS user. So the Computer never
# runs as the deploy user (dell3 is in the docker group: root, in effect, and
# owns /data/raft with every secret). It runs as its own user, AGENT_USER,
# which this script fences off:
#   - /data/raft (env files, database dumps) is closed to other users;
#   - a firewall that matches only AGENT_USER's own connections refuses the
#     container and cluster networks (10/8, 172.16/12) and the host's
#     loopback services (Postgres and RisingWave's published ports, containerd,
#     Clash, ...). Raft itself (127.0.0.1:443) and the internet stay open;
#   - its user slice gets memory and CPU limits, so agents can't starve the
#     database;
#   - RAFT_HOST resolves to 127.0.0.1 on this box: the host's own Clash TUN
#     answers it with a fake address that leads nowhere.
# Idempotent: run it again after changing it.
set -euo pipefail

AGENT_USER=${AGENT_USER:-raft-agent}
RAFT_HOST=${RAFT_HOST:-raft.efflora-ai.com}
RAFT_HOME=${RAFT_HOME:-/data/raft}
AGENT_MEMORY_MAX=${AGENT_MEMORY_MAX:-16G}
AGENT_CPU_QUOTA=${AGENT_CPU_QUOTA:-1600%}
# Loopback ports AGENT_USER may not connect to (443, Raft, stays open).
BLOCKED_LOOPBACK_PORTS=${BLOCKED_LOOPBACK_PORTS:-24566,25432,39455,10248,10249,9099,6800,7897,7899,8700,41011}

[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 1; }

# 1. The user: no sudo, no docker.
if ! id "$AGENT_USER" >/dev/null 2>&1; then
  useradd --create-home --shell /bin/bash "$AGENT_USER"
  echo "created user $AGENT_USER"
fi
for g in sudo docker adm lxd; do
  if grep -qx "$g" <<< "$(id -nG "$AGENT_USER" | tr ' ' '\n')"; then
    echo "$AGENT_USER must not be in group $g" >&2; exit 1
  fi
done
chmod 750 "/home/$AGENT_USER"
# Its systemd user manager runs without a login, so the Computer's unit starts at boot.
loginctl enable-linger "$AGENT_USER"

# 2. Secrets and dumps: owner only.
chmod 750 "$RAFT_HOME"
[ -d "$RAFT_HOME/backups" ] && chmod 700 "$RAFT_HOME/backups" && find "$RAFT_HOME/backups" -type f -exec chmod 600 {} +

# 3. The Raft host resolves to this box itself.
if ! grep -qE "^[0-9.]+[[:space:]]+$RAFT_HOST([[:space:]]|\$)" /etc/hosts; then
  printf '127.0.0.1 %s  # Raft on this box (selfhost/bin/setup-agent-host.sh)\n' "$RAFT_HOST" >> /etc/hosts
fi

# 4. The firewall, as a unit so it comes back at boot.
cat > /usr/local/sbin/raft-agent-firewall <<EOF
#!/usr/bin/env bash
# Written by selfhost/bin/setup-agent-host.sh: what $AGENT_USER's own connections may not reach.
set -euo pipefail
iptables -N RAFT_AGENT 2>/dev/null || true
iptables -F RAFT_AGENT
iptables -A RAFT_AGENT -o lo -p tcp -m multiport --dports $BLOCKED_LOOPBACK_PORTS -j REJECT --reject-with tcp-reset
iptables -A RAFT_AGENT -d 10.0.0.0/8 -j REJECT
iptables -A RAFT_AGENT -d 172.16.0.0/12 -j REJECT
iptables -C OUTPUT -m owner --uid-owner $AGENT_USER -j RAFT_AGENT 2>/dev/null \\
  || iptables -I OUTPUT 1 -m owner --uid-owner $AGENT_USER -j RAFT_AGENT
EOF
chmod 755 /usr/local/sbin/raft-agent-firewall
cat > /etc/systemd/system/raft-agent-firewall.service <<EOF
[Unit]
Description=Fence off the Raft agent user ($AGENT_USER) from local services
After=network.target docker.service
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/local/sbin/raft-agent-firewall
[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable raft-agent-firewall.service >/dev/null
systemctl restart raft-agent-firewall.service

# 5. Limits for everything the user runs.
uid=$(id -u "$AGENT_USER")
systemctl set-property "user-$uid.slice" MemoryMax="$AGENT_MEMORY_MAX" CPUQuota="$AGENT_CPU_QUOTA"

echo "ok: $AGENT_USER (uid $uid), firewall on, limits MemoryMax=$AGENT_MEMORY_MAX CPUQuota=$AGENT_CPU_QUOTA"
