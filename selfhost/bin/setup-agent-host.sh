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
#     container and cluster networks (10/8, 172.16/12), link-local addresses
#     (169.254/16: cloud metadata services) and shared address space (100.64/10,
#     CGNAT), any BLOCKED_LAN_CIDRS, and the host's loopback services (Postgres
#     and RisingWave's published ports, containerd, Clash, ...) over IPv4 and,
#     with ip6tables, IPv6. Raft itself (127.0.0.1:443) and the internet stay open;
#   - its user slice gets memory, CPU and process-count limits, so agents can't
#     starve the database or fork-bomb the box;
#   - RAFT_HOST resolves to 127.0.0.1 on this box: the host's own Clash TUN
#     answers it with a fake address that leads nowhere.
# Idempotent: run it again after changing it.
set -euo pipefail

AGENT_USER=${AGENT_USER:-raft-agent}
RAFT_HOST=${RAFT_HOST:-raft.efflora-ai.com}
RAFT_HOME=${RAFT_HOME:-/data/raft}
AGENT_MEMORY_MAX=${AGENT_MEMORY_MAX:-16G}
AGENT_CPU_QUOTA=${AGENT_CPU_QUOTA:-1600%}
AGENT_TASKS_MAX=${AGENT_TASKS_MAX:-2048}
# Loopback ports AGENT_USER may not connect to (443, Raft, stays open; 10443 is the Proxy Protocol public tunnel port).
BLOCKED_LOOPBACK_PORTS=${BLOCKED_LOOPBACK_PORTS:-10443,24566,25432,39455,10248,10249,9099,6800,7897,7899,8700,41011}
# The office LAN, comma separated (e.g. 192.168.0.0/16), refused too. Empty by default: dell3 sits on
# 192.168.101.0/24, and agents may need a LAN DNS server or proxy there. The nameservers in
# /etc/resolv.conf stay reachable on port 53 when they fall inside (selfhost/README.md「在 dell3 上跑 Agent」).
BLOCKED_LAN_CIDRS=${BLOCKED_LAN_CIDRS:-}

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
# A local address in 100.64/10 (Tailscale, some Clash TUN setups) would be cut off for the agent.
if ip -4 -o addr show 2>/dev/null | awk '{split($4, a, "."); if (a[1] == 100 && a[2] >= 64 && a[2] <= 127) found = 1} END {exit !found}'; then
  echo "warning: this box has an address in 100.64.0.0/10; $AGENT_USER can no longer reach that network" >&2
fi
lan_rules=""
if [ -n "$BLOCKED_LAN_CIDRS" ]; then
  # The resolver the agent's own lookups go to, if it lives inside a refused network.
  for ns in $(awk '$1 == "nameserver" && $2 ~ /^[0-9.]+$/ && $2 !~ /^127\./ {print $2}' /etc/resolv.conf 2>/dev/null); do
    lan_rules+="iptables -A RAFT_AGENT -d $ns -p udp --dport 53 -j RETURN"$'\n'
    lan_rules+="iptables -A RAFT_AGENT -d $ns -p tcp --dport 53 -j RETURN"$'\n'
  done
  for cidr in ${BLOCKED_LAN_CIDRS//,/ }; do
    [[ $cidr =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}/[0-9]{1,2}$ ]] || { echo "BLOCKED_LAN_CIDRS: not an IPv4 CIDR: $cidr" >&2; exit 1; }
    lan_rules+="iptables -A RAFT_AGENT -d $cidr -j REJECT"$'\n'
  done
fi
cat > /usr/local/sbin/raft-agent-firewall <<EOF
#!/usr/bin/env bash
# Written by selfhost/bin/setup-agent-host.sh: what $AGENT_USER's own connections may not reach.
set -euo pipefail
iptables -N RAFT_AGENT 2>/dev/null || true
iptables -F RAFT_AGENT
iptables -A RAFT_AGENT -o lo -p tcp -m multiport --dports $BLOCKED_LOOPBACK_PORTS -j REJECT --reject-with tcp-reset
iptables -A RAFT_AGENT -d 10.0.0.0/8 -j REJECT
iptables -A RAFT_AGENT -d 172.16.0.0/12 -j REJECT
iptables -A RAFT_AGENT -d 169.254.0.0/16 -j REJECT
iptables -A RAFT_AGENT -d 100.64.0.0/10 -j REJECT
${lan_rules}iptables -C OUTPUT -m owner --uid-owner $AGENT_USER -j RAFT_AGENT 2>/dev/null \\
  || iptables -I OUTPUT 1 -m owner --uid-owner $AGENT_USER -j RAFT_AGENT
# The same loopback services over IPv6 ([::1]), where the box has ip6tables.
if command -v ip6tables >/dev/null 2>&1; then
  ip6tables -N RAFT_AGENT 2>/dev/null || true
  ip6tables -F RAFT_AGENT
  ip6tables -A RAFT_AGENT -o lo -p tcp -m multiport --dports $BLOCKED_LOOPBACK_PORTS -j REJECT --reject-with tcp-reset
  ip6tables -C OUTPUT -m owner --uid-owner $AGENT_USER -j RAFT_AGENT 2>/dev/null \\
    || ip6tables -I OUTPUT 1 -m owner --uid-owner $AGENT_USER -j RAFT_AGENT
fi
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
systemctl set-property "user-$uid.slice" MemoryMax="$AGENT_MEMORY_MAX" CPUQuota="$AGENT_CPU_QUOTA" TasksMax="$AGENT_TASKS_MAX"

echo "ok: $AGENT_USER (uid $uid), firewall on, limits MemoryMax=$AGENT_MEMORY_MAX CPUQuota=$AGENT_CPU_QUOTA TasksMax=$AGENT_TASKS_MAX"
