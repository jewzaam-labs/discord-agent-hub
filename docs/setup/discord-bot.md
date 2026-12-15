# Set up the Discord bot for discord-agent-hub

Baseline how-to for a new installation. The hub uses its **own** bot application and its **own** main channel. It never uses the token or channel of any other bot (in particular not the existing `discord-router` bot), because a bot token may only be driven by one gateway connection in this setup.

Time: about 15 minutes. You need: a Discord account that owns or administers the server, and a shell on the machine that will run the hub.

## 1. Create the application and bot

1. Open the Discord Developer Portal: <https://discord.com/developers/applications> and choose **New Application**. Name it (for example `agent-hub`). Accept the terms.
2. **General Information:** note the **Application ID** (not a secret).
3. **Installation** page: set **Install Link** to **None** and save. (A private bot cannot keep Discord's default install link; turning Public Bot off in the next step fails with "Private application cannot have a default authorization link" until this is done. The bot is added with the link in section 2 instead.)
4. **Bot** page:
   - **Public Bot: OFF** (only you can add it to a server).
   - **Requires OAuth2 Code Grant: OFF.**
   - **Privileged Gateway Intents:** turn **Message Content Intent ON** (without it the bot receives messages with empty text). Leave **Presence Intent** and **Server Members Intent** OFF; the hub does not need them.
   - **Reset Token**, then copy the token. It is shown once. Keep it on the clipboard only until section 5; never paste it into Discord, chat, a PR, a commit or a file other than the one in section 5.

## 2. Invite the bot to your server

Open this link after replacing `<APPLICATION_ID>`:

```
https://discord.com/oauth2/authorize?client_id=<APPLICATION_ID>&scope=bot&permissions=563276371053632
```

Pick the server and confirm. The permission number grants exactly:

| Permission               | Bit | Used for                               |
| ------------------------ | --- | -------------------------------------- |
| Add Reactions            | 6   | Status reactions on your messages      |
| View Channels            | 10  | See the main channel and its threads   |
| Send Messages            | 11  | Replies in the main channel            |
| Embed Links              | 14  | Link previews in replies               |
| Attach Files             | 15  | Screenshots and files from sessions    |
| Read Message History     | 16  | Catch up after a restart               |
| Manage Threads           | 34  | Rename, archive and unarchive threads  |
| Create Public Threads    | 35  | One thread per session                 |
| Send Messages in Threads | 38  | Replies inside session threads         |
| Send Polls               | 49  | Questions from sessions shown as polls |

(Bit values from Discord's permissions reference, <https://discord.com/developers/docs/topics/permissions>.)

## 3. Create the main channel

1. In the server, create a text channel for the hub, for example `#agent-hub`. Private is fine.
2. If private: **Edit Channel > Permissions**, add the bot's role (named after the application) and allow **View Channel**, **Send Messages**, **Send Messages in Threads**, **Create Public Threads**, **Read Message History**.
3. Do not reuse the channel of any other bot.

## 4. Collect the IDs (none of these are secrets)

1. Discord **User Settings > Developer > Developer Mode: ON**.
2. Right-click the server icon > **Copy Server ID**.
3. Right-click the new channel > **Copy Channel ID**.
4. Click your own name (left-click; in the Windows Discord app this opens your profile card) > **Copy User ID**. This is the only user the hub will obey.
5. Together with the Application ID from step 1, that is four numbers.

## 5. Store the token on the hub machine

The token is stored in one file readable only by your account. The hub reads it at start and never prints or logs it.

| OS      | Config folder                                                             |
| ------- | ------------------------------------------------------------------------- |
| Windows | `%APPDATA%\discord-agent-hub\`                                            |
| Linux   | `~/.config/discord-agent-hub/` (or `$XDG_CONFIG_HOME/discord-agent-hub/`) |

Run the script from the repository root; it prompts for the token with hidden input, checks its shape, writes `secrets.env` and restricts access:

- Windows (PowerShell): `powershell -ExecutionPolicy Bypass -File scripts\set-token.ps1`
- Linux: `sh scripts/set-token.sh`

If the token ever leaks: **Reset Token** in the portal and run the script again.

## 6. Write the non-secret configuration

Create `config.json` in the same config folder:

```json
{
  "applicationId": "<APPLICATION_ID>",
  "guildId": "<SERVER_ID>",
  "mainChannelId": "<CHANNEL_ID>",
  "userId": "<YOUR_USER_ID>"
}
```

IDs are strings (they exceed JavaScript's safe integer range).

## 7. Check

Install dependencies once (`make install`, which runs `npm ci --ignore-scripts`), then run `npm run check:discord`. It validates, without changing anything: the config IDs, the token, that the bot belongs to the configured application, Public Bot off, Message Content intent on, the bot is in the server, the main channel is visible, your user is in the server, and the bot has all ten permissions in the main channel (computed from roles and channel overwrites). Typical failures: `401` token wrong or reset; `403` bot not in the server or missing channel permission; `404` wrong channel or server ID; messages arrive empty: Message Content Intent is off.

## Security notes

- Only the configured user ID is obeyed; everyone else in the server is ignored. Anyone the hub obeys can run work on the host, so keep that ID correct.
- Outgoing messages restrict mentions to that user (`allowed_mentions`).
- Discord is not a private channel; do not send confidential material through it.
