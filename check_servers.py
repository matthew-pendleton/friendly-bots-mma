import os
import json
import urllib.request
import urllib.error

# 1. Load .env manually (no packages needed)
if os.path.exists(".env"):
    with open(".env") as f:
        for line in f:
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                os.environ[k.strip()] = v.strip().strip('"').strip("'")

# Update "DISCORD_TOKEN" if your .env uses a different variable name
TOKEN = os.getenv("DISCORD_TOKEN")

def discord_api(endpoint, method="GET", data=None):
    url = f"https://discord.com{endpoint}"
    headers = {
        "Authorization": f"Bot {TOKEN}",
        "User-Agent": "DiscordBot (https://discord.com, 1.0)",
        "Content-Type": "application/json"
    }
    body = json.dumps(data).encode("utf-8") if data else None
    req = urllib.request.Request(url, data=body, headers=headers, method=method)
    with urllib.request.urlopen(req) as resp:
        return json.loads(resp.read().decode("utf-8"))

# 2. Fetch all servers
guilds = discord_api("/users/@me/guilds")
print(f"Found {len(guilds)} servers:\n---")

for g in guilds:
    gid = g["id"]
    name = g["name"]
    link = f"https://discord.com{gid} (No invite perms)"

    # 3. Try to fetch existing invites (if bot has Manage Server)
    try:
        invites = discord_api(f"/guilds/{gid}/invites")
        if invites:
            link = f"https://discord.gg{invites[0]['code']}"
    except urllib.error.HTTPError:
        # 4. Fallback: try creating a 1-hour invite on the first text channel
        try:
            channels = discord_api(f"/guilds/{gid}/channels")
            for ch in channels:
                if ch["type"] == 0:  # 0 = Text Channel
                    try:
                        inv = discord_api(
                            f"/channels/{ch['id']}/invites",
                            method="POST",
                            data={"max_age": 3600, "max_uses": 1}
                        )
                        link = f"https://discord.gg{inv['code']}"
                        break
                    except urllib.error.HTTPError:
                        continue
        except urllib.error.HTTPError:
            pass

    print(f"Name: {name} | ID: {gid} | Link: {link}")
