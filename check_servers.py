import os
import json
import subprocess

# 1. Load .env & auto-detect token variable
TOKEN = None
if os.path.exists(".env"):
    with open(".env") as f:
        for line in f:
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                k, v = k.strip(), v.strip().strip('"').strip("'")
                if "TOKEN" in k.upper() and v:
                    TOKEN = v

if not TOKEN:
    print("ERROR: No token variable found in .env")
    exit(1)

def discord_api(endpoint, method="GET", data=None):
    url = f"https://discord.com{endpoint}"
    cmd = [
        "curl", "-s", "-X", method,
        "-H", f"Authorization: Bot {TOKEN}",
        "-H", "Content-Type: application/json",
        url
    ]
    if data:
        cmd.extend(["-d", json.dumps(data)])
    res = subprocess.run(cmd, capture_output=True, text=True)
    try:
        return json.loads(res.stdout)
    except json.JSONDecodeError:
        print(f"Non-JSON response from {endpoint}:\n{res.stdout[:300]}")
        exit(1)

# 2. Fetch all servers
guilds = discord_api("/users/@me/guilds")
if isinstance(guilds, dict) and "message" in guilds:
    print(f"Discord API Error: {guilds}")
    exit(1)

print(f"Found {len(guilds)} servers:\n---")

for g in guilds:
    gid = g["id"]
    name = g["name"]
    link = f"https://discord.com{gid} (No invite perms)"

    # 3. Try existing invites
    invites = discord_api(f"/guilds/{gid}/invites")
    if isinstance(invites, list) and len(invites) > 0:
        link = f"https://discord.gg{invites[0]['code']}"
    else:
        # 4. Fallback: create a 1-hour invite on the first text channel
        channels = discord_api(f"/guilds/{gid}/channels")
        if isinstance(channels, list):
            for ch in channels:
                if ch.get("type") == 0:
                    inv = discord_api(
                        f"/channels/{ch['id']}/invites",
                        method="POST",
                        data={"max_age": 3600, "max_uses": 1}
                    )
                    if isinstance(inv, dict) and "code" in inv:
                        link = f"https://discord.gg{inv['code']}"
                        break

    print(f"Name: {name} | ID: {gid} | Link: {link}")
