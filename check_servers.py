import os
import discord

# Read .env manually without extra packages
with open(".env") as f:
    for line in f:
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            key, val = line.split("=", 1)
            os.environ[key.strip()] = val.strip().strip('"').strip("'")

# Change "DISCORD_TOKEN" if your .env uses a different variable name
TOKEN = os.getenv("DISCORD_TOKEN")

intents = discord.Intents.default()
client = discord.Client(intents=intents)

@client.event
async def on_ready():
    print(f"Logged in as {client.user} (Servers: {len(client.guilds)})\n---")
    for guild in client.guilds:
        print(f"Name: {guild.name} | ID: {guild.id} | Members: {guild.member_count}")
    await client.close()

client.run(TOKEN)
