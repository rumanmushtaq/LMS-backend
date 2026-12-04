# Video relay (TURN) for the class room

The two-way class room sends video straight between the tutor's and the
students' browsers. On many mobile-data and office networks the two browsers
cannot reach each other directly, and then one or both sides see no video.
A TURN relay fixes that: when a direct connection is impossible, the video
goes through the relay instead. Browsers that *can* connect directly still
do, so the relay only carries the calls that need it.

We run **coturn** (free, open source) on our own VPS. The backend gives each
person in a class a relay password that expires after 6 hours, signed with a
secret only the backend and coturn know (coturn's `use-auth-secret`).

Server: Hostinger VPS `72.62.162.217`, Ubuntu 24.04, managed with CloudPanel.

## 1. Install coturn (on the VPS, over SSH)

```bash
sudo apt update
sudo apt install -y coturn
```

## 2. Make a secret

```bash
openssl rand -hex 32
```

Keep this value. It goes in two places: coturn's config (step 3) and the
backend's `.env` (step 6). Never commit it or paste it in chat.

## 3. Configure coturn

Replace the contents of `/etc/turnserver.conf` with the following. Put your
secret in place of `PASTE_SECRET_HERE`.

```ini
listening-port=3478
fingerprint
use-auth-secret
static-auth-secret=PASTE_SECRET_HERE
realm=varona-academy
external-ip=72.62.162.217

# Ports the relayed video uses. Must match the firewall rule in step 5.
min-port=49160
max-port=49200

# Never relay into the server's own or private networks.
no-multicast-peers
denied-peer-ip=0.0.0.0-0.255.255.255
denied-peer-ip=10.0.0.0-10.255.255.255
denied-peer-ip=100.64.0.0-100.127.255.255
denied-peer-ip=127.0.0.0-127.255.255.255
denied-peer-ip=169.254.0.0-169.254.255.255
denied-peer-ip=172.16.0.0-172.31.255.255
denied-peer-ip=192.168.0.0-192.168.255.255

# Limits so one person cannot use up the server.
user-quota=12
total-quota=300
max-bps=3000000

no-cli
no-tls
no-dtls
log-file=/var/log/turnserver.log
simple-log
```

## 4. Start it

```bash
echo 'TURNSERVER_ENABLED=1' | sudo tee /etc/default/coturn
sudo systemctl enable --now coturn
sudo systemctl status coturn --no-pager
```

## 5. Open the firewall

Open these in **both** the Hostinger panel firewall (hPanel → VPS →
Firewall) and CloudPanel (Admin Area → Security → Firewall), if each has one
active:

| Port | Protocol | What |
|---|---|---|
| 3478 | UDP | relay signalling |
| 3478 | TCP | relay signalling (networks that block UDP) |
| 49160–49200 | UDP | relayed video |

If `ufw` is active on the server too:

```bash
sudo ufw allow 3478/udp
sudo ufw allow 3478/tcp
sudo ufw allow 49160:49200/udp
```

## 6. Tell the backend

Add to the backend's `.env` on the server:

```env
TURN_URLS=turn:72.62.162.217:3478,turn:72.62.162.217:3478?transport=tcp
TURN_SECRET=the-same-secret-as-step-3
```

Then restart the backend the way it is normally deployed.

## 7. Check it works

1. Open a class room as the tutor on one phone using **mobile data**, and as
   the student on another device on **Wi-Fi**. Both should see and hear each
   other.
2. On the server, while the call runs:

   ```bash
   sudo tail -n 20 /var/log/turnserver.log
   ```

   Lines with `ALLOCATE` and `success` mean the relay carried the call.

## Cost and capacity

Free: coturn runs on the existing VPS. Only calls that cannot connect
directly use it, at about 1–3 Mbps per person, counted against the VPS's
monthly traffic (about 8 TB on the current plan).
