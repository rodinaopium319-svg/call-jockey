# call-jockey

A WhatsApp bot that calls one number and plays your own audio files into the call, one after another.

It runs on [Baileys](https://github.com/WhiskeySockets/Baileys) 7.2 and its `baileys-voip` package, which does the calling (signalling, media relay, MLow/Opus audio) inside WebAssembly. `node-datachannel` carries the media link and `ffmpeg` decodes your files.

It does 1:1 calls, plays files from its media folder, and can also search for a song by name and stream it straight into the call with `yt-dlp` (nothing is written to disk).

## What it does

- Pairs the bot's own WhatsApp number once, by 8-character code, and keeps the session on disk.
- On a command, calls the configured number and plays a file into the call.
- Queues the tracks: when one finishes, the next one starts.
- Turns words into audio: local file first, then a YouTube search, then a SoundCloud search.
- Hangs up when the queue is empty (configurable).
- Logs every call state change (`offering -> ringing -> active -> ended`) to the console.

## What you need

- A second WhatsApp number, **not** your main one, already registered in WhatsApp on some phone. The bot links to it as a linked device, exactly like WhatsApp Web does.
- Node.js 20.18 or newer.
- `ffmpeg` and `yt-dlp` on the PATH (the Dockerfile installs both).
- A place to run it that stays on: a phone with Termux, a small server, or Railway.

## Configuration

Everything comes from environment variables.

| Variable | Default | Meaning |
| --- | --- | --- |
| `BOT_NUMBER` | none | The bot's own number in international form, digits only (`201234567890`). Only needed to print the pairing code the first time. |
| `OWNER_NUMBER` | none | The only number allowed to send commands, digits only. |
| `TARGET_NUMBER` | `OWNER_NUMBER` | The number the bot calls. |
| `OWNER_LID` | none | The owner's WhatsApp LID (the `1234@lid` id), if WhatsApp addresses his chat that way. Comma-separate several. |
| `TARGET_LID` | first `OWNER_LID` | The LID the bot dials. WhatsApp refuses a call to a bare phone number, so this is what makes calls work. |
| `YTDLP_PATH` | `yt-dlp` | The `yt-dlp` binary. |
| `YT_START_TIMEOUT_MS` | `25000` | How long to wait for audio before giving up on a link or a search. |
| `AUTH_DIR` | `./auth` | Where the WhatsApp session is stored. On a host, point it at the volume. |
| `MEDIA_DIR` | `./media` | Where the audio files are. |
| `COMMAND_PREFIX` | `!` | Command prefix. Arabic words work without it. |
| `PERMS_FILE` | `permissions.json` next to `AUTH_DIR` | Where the per-group promotions are stored. With `AUTH_DIR=/data/auth` this lands on the volume as `/data/permissions.json`. |
| `ADMINS_CAN_COMMAND` | `false` | Let a group's own admins command the bot without being promoted. |
| `GROUP_ACTIVE_TIMEOUT_MS` | `120000` | How long a group call may take to become active before the bot hangs up. |
| `CALL_ACTIVE_TIMEOUT_MS` | `45000` | How long to wait for the other side to answer. |
| `AUTO_HANGUP_WHEN_QUEUE_EMPTY` | `true` | Hang up when the last file ends. |
| `REPLY_IN_CHAT` | `true` | Answer commands in the chat. |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error`. |

## Run it

```sh
npm install
BOT_NUMBER=201234567890 OWNER_NUMBER=201000000000 npm start
```

The first start prints a pairing code in the log:

```
----------------------------------------------------------
  PAIRING CODE: ABCD-1234
  On the phone that has the bot number: WhatsApp -> Linked
  devices -> Link a device -> "Link with phone number instead"
  -> type the code. The code expires in a couple of minutes.
----------------------------------------------------------
```

Then on the phone that holds the **bot's** number:

1. Open WhatsApp and go to **Settings -> Linked devices -> Link a device**.
2. Choose **Link with phone number instead**.
3. Type the 8 characters from the log.

When it works the log shows `[wa] connected as ...`. The session is saved in `AUTH_DIR`, so a restart does not ask again. If the pairing code expires, restart the bot to get a new one.

Note: WhatsApp logs a linked device out if the phone with the account is not used for 14 days, so open that WhatsApp now and then.

## Put audio files on it

Drop `.mp3`, `.m4a`, `.ogg`, `.opus`, `.wav` or `.flac` files in `MEDIA_DIR` (default `media/`). Subfolders are ignored.

## Commands

Send these from the owner's number, or from the bot's own chat with itself.

| Command | What it does |
| --- | --- |
| `شغل` / `!play` | Call and play every file in the media folder, in name order. |
| `شغل مرجان مصطفى الجن` / `!play omri` | Play the matching files; if nothing matches, search YouTube and then SoundCloud and stream the first hit. |
| `!yt <link>` | Stream a YouTube link directly. |
| `لينك` / `!link` | Start a call, post the WhatsApp call link in the chat, join it, and wait for a song. Everyone who taps the link joins the same call. |
| `اهمس` | Reply to someone's message in a group and send this alone: the bot asks for the words privately, and your next private message goes to that one person only, as a group message nobody else can read. |
| `اهمس <text>` | The same, with the text in the command, for when it is nothing secret. The text can also sit on the next line. |
| `علي الصوت` / `علي 150` | Turn the bot's audio up one step (20 points), or to a given percentage. |
| `وطي الصوت` / `وطي 60` | Turn it down one step, or to a given percentage. |
| `صوت 150` | Set the volume, 0 to 200 percent. `صوت` alone reports the current level. |
| `كتم` | Mute the bot without stopping the track or the call. `صوت 100` brings it back. |
| `سكب` / `!skip` | Stop the current track and start the next one. |
| `وقف` / `!stop` | Clear the queue and hang up. |
| `حالة` / `!status` | The call state, what is playing, what is waiting. |
| `!list` | The audio files the bot can see. |
| `!help` | The command list. |

Volume is a gain applied to the outgoing PCM inside the player (`createAudioResource(..., { inlineVolume: true })` and `resource.volume.setVolume()`), so it changes without restarting the track, and it resets to 100 when the call ends. It is not an ffmpeg `volume=` filter: the transcode process is started once per track and cannot be retuned mid-stream, while the player's own gain can.

Arabic file names match however they are typed: `مصطفى` and `مصطفي` are the same word to the bot, and diacritics are ignored. Replies are short and in Arabic.

## Groups and who may command the bot

Direct chat: only the owner (`OWNER_NUMBER` / `OWNER_LID`) and the bot's own chat with itself.

Group: the owner, plus the people **he promoted in that group**. A promotion is per group: promoted in group A, that person can command the bot in group A only, and nowhere else. Everyone else is ignored completely, with no reply, even if the words are a valid command.

| Command | Who | What it does |
| --- | --- | --- |
| `رفع مشرف @someone` | owner only | Lets that person command the bot in this group. |
| `شيل مشرف @someone` | owner only | Takes that permission away. |

The grants live in `PERMS_FILE` (on the volume), so a restart or a redeploy keeps them. A phone number works in place of a mention: `رفع مشرف 201234567890`.

If you want a group's own admins to be able to command the bot without promoting them one by one, set `ADMINS_CAN_COMMAND=true`.

## When someone calls the bot

The bot answers a direct call from the owner, or from anyone he promoted in any group. It says so in the owner's chat and then keeps taking commands: `شغل <song>` plays into the call that is already up instead of dialing a new one. It does not hang up when the track ends; `وقف` ends the call.

A group call invitation (someone starts a group call in a group the bot is in) is answered when the person who started it is the owner or promoted in that group, and the bot then streams into that group call.

A private call is answered for the owner only, whatever else someone is promoted to. A promoted person never reaches the audio by ringing the bot: they tap the call link the bot posts in the group (`لينك`). Every other incoming call is declined without a reply.

There is no API in `baileys-voip` for WhatsApp's newer joinable "voice chat" room: the package can ring a group (`placeGroupCall`), answer an invitation into a group call, and create or join a call link, but it cannot create or enter a voice-chat room that does not ring.

## YouTube, measured

YouTube search works from this server; extraction mostly does not. Measured from inside the Railway container on 2026-12-15, yt-dlp 2026.12.12, Node v22.24.0, ten searches and five extractions per configuration:

| Configuration | Search | Extraction |
| --- | --- | --- |
| yt-dlp defaults | 10/10 | 0/5 |
| `--js-runtimes node` | 10/10 | 1/5 |
| node + `player_client=tv` | 10/10 | 0/5 |
| node + `player_client=mweb` | 10/10 | 0/5 |
| node + `player_client=web_safari` | 10/10 | 0/5 |
| node + `player_client=android_vr` | 10/10 | 1/5 |
| node + `player_client=tv_samsung` | 10/10 | 0/5 |
| node + `player_client=visionos` | 10/10 | 0/5 |

Ten real audio downloads with the best configuration: **1/10**. The wall is "Sign in to confirm you're not a bot", which is decided by the source IP, not by the client or by a PO token: the PO token provider's own README says a token "does not bypass IP-based login restrictions", and YouTube's search endpoint (which does answer) is a different endpoint from the player one that refuses. So YouTube is tried first and usually falls through to SoundCloud, which is why SoundCloud is still in the search list. The `--js-runtimes node` flag is set anyway: it is needed for YouTube extraction at all, and it is the one setting that produced any extraction.

## The menu and stickers

`منيو` sends one message: his clip (`media/menu.mp4`, a 320x320 H.264 MP4 sent with `gifPlayback: true`, which is how WhatsApp shows a GIF) with the menu as its body, and the sections as pressable rows when WhatsApp allows them.

The menu is six sections, each one screen: تشغيل / الصوت / المكالمة والهمس / الإدارة / الروابط والمشرفين / الاستيكر. The top screen is the name `عبودي`, one line, and the six sections by number; a section shows its own commands one per line and `0 · رجوع`. The words inside a section are the commands themselves, so nothing has to be learned twice.

WhatsApp decides whether an account may send real buttons and refuses without warning, so `runMenuCommand` tries three shapes in order and remembers the first the server accepts: a native `single_select` list (`interactive`), then `replyButtons`, then the same menu as plain text under the clip. Each refusal is logged with WhatsApp's own words, and the accepted shape is reused until it stops working. A pressed row or button is read with `getInteractiveResponse`, and a bare number typed while the menu is open opens that section; both expire after thirty minutes.

Send the bot a photo and it answers with a sticker made from it: `ffmpeg` scales the picture so the short side fills 512, crops it square, and encodes one frame as WebP. Send a video and it answers with an animated sticker: the same treatment, 15 frames a second, at most six seconds, encoded with `libwebp_anim`.

The square is always filled by cropping, never by padding, so there are no white bars or empty edges around a sticker: `scale=...:force_original_aspect_ratio=increase` guarantees the picture covers the square before the crop. A tall clip is cropped from a point a little above centre (`(ih-oh)*0.3`) so faces are not cut at the chin, and a wide one from the middle. Black bars baked into the source are trimmed first with `cropdetect`, so the crop works on the picture rather than on the bars. If the result is over 900 KB it is made again at lower quality rather than sent and refused. Both run only for people who may command the bot, so a stranger's picture in a group gets no answer, and files over 24 MB are ignored instead of being pulled into a 0.5 GB box.

Baileys sets `isAnimated` on the sticker message itself by reading the WebP header (`isAnimatedWebp`), so nothing has to be flagged by hand.

### Stickers with sound

Supported, by the Baileys build in this repo. `sock.sendMessage(jid, { sticker, sound })` sends a sticker that carries audio: Baileys reads the sound, checks WhatsApp's own limits (1 MB, 30 seconds, and only Ogg Opus or MP4/M4A, which it detects from the bytes), uploads it next to the WebP, sets `stickerMessage.audioMessage`, and wraps the whole message as `audioStickerMessage` (`lib/Utils/sticker-sound.js`, `lib/Utils/messages.js` around line 583). That wrapper is the shape WhatsApp Web itself uses, so clients that do not know sound stickers skip the message instead of breaking. Sound is refused for channels, statuses and bot chats.

The bot uses it the obvious way: a video sent to it becomes an animated sticker carrying that video's own audio, converted to Ogg Opus at 32 kbps mono and cut at 30 seconds. A video with no audio track stays a silent sticker, and so does anything whose sound comes out over 1 MB.

## Group admin tools

All of these are the owner's own tools: a promoted person gets a short refusal, everyone else is ignored. The bot must be an **admin** in the group, or WhatsApp refuses the action; the bot says that plainly in one line instead of pretending it worked.

| Command | What it does |
| --- | --- |
| `طرد` | Reply to someone's message (or mention them) and send this: the bot removes them from the group. |
| `رفع ادمن` / `تنزيل ادمن` | Same reply-to-someone shape: makes them a group admin, or takes the admin role away. |
| `اقفل الجروب` / `افتح الجروب` | WhatsApp's own group setting: only admins can send, or everyone can again. |
| `منع روابط` / `شغل روابط` | Deletes any member's message that carries a link, as it arrives. |
| `مسح المطرودين` | Forgets everyone the bot removed from this group, so they are allowed back. |
| `تنزيل جميع الادمن` | Demotes every admin in the group except the bot and the owner, one report per person. The group creator cannot be demoted by anyone; that line says so. |
| `قائمة المشرفين` | Sends the owner a private message: per group, its invite link, the group's own WhatsApp admins, and the people he promoted for the bot, each as a name and number. In a group it reports that group; in a private chat it covers every group the bot is in, or the one he names. |

How each one is sent:

- `رفع ادمن` and `تنزيل ادمن` also work from a private chat, because he is not necessarily a member of the groups the bot is in. A private command has no group of its own, so the bot looks through the groups **it** is in, finds the groups that person is a member of, and acts when exactly one matches. When the person is in several, it answers with the group names in one line and asks him to add `في <اسم الجروب>`. Nothing about this depends on him being in the group; the bot acts on its own membership and its own admin role.

`طرد`, `رفع ادمن`, `تنزيل ادمن` are `sock.groupParticipantsUpdate(jid, [person], 'remove' | 'promote' | 'demote')`, which is one `<iq type="set" xmlns="w:g2">` carrying `<remove|promote|demote><participant jid="..."/></...>`. WhatsApp answers per participant: `200` means it worked, `401`/`403` means the bot is not allowed, `404` means that person is not in the group.
- `اقفل الجروب` is `sock.groupSettingUpdate(jid, 'announcement')`, and `افتح الجروب` is `'not_announcement'`. This is group-wide: it silences every non-admin, not one person. WhatsApp has no per-member mute; the only per-person tool is removing them.
- The links blocker deletes with `sock.sendMessage(jid, { delete: key })` where the key is the member's own message. Baileys spots that shape and marks the stanza `edit='8'`, which is WhatsApp's admin revoke of someone else's message. It is deletion, not prevention: the message lands in the chat first and is then removed, leaving "this message was deleted". The owner's own messages, and commands that need a link (`يوت <لينك>`), are left alone.
- `مسح المطرودين` only clears the list; it does not re-add anyone.

The links switch and the kicked list are kept per group in `groups.json` next to `permissions.json` on the volume, so they survive a restart. A person the bot removed with `طرد` is remembered: if he rejoins by any invite link, the bot removes him again, on the participant-add event and again if a message from him arrives. One log line each time, nothing posted in the group.

## Whispers

Reply to someone's message in a group and type `اهمس` on its own, with no text. Typing the words in the group would show them to the whole group, so the bot asks for them privately instead:

1. In the group, reply to the person's message and send `اهمس`.
2. The bot sends you a private message naming the group and the person, and asking for the words.
3. Your next private message is the whisper. A command you send instead (`شغل`, `وقف`, `صوت`...) still runs as a command and leaves the whisper waiting.
4. The whisper goes to that person in the group, prefixed with your name and quoting the message you replied to.

`الغاء` (or `الغي`, `cancel`) privately drops a waiting whisper, and so does waiting more than five minutes: the bot tells you when it drops it. One whisper waits per person: a second `اهمس` from the same person replaces his own and says so, and a whisper started by someone else in the group neither replaces nor answers his. The prompt and any failure line go to the person who typed `اهمس`, never to the owner.

A promoted person's private chat with the bot carries the whisper text and nothing else: any other command he sends there is ignored, with no reply. His commands work only in the group where he was promoted, and taking the promotion away stops both at once, without a restart. `اهمس <text>` still works in one step for a whisper that is not secret.

The bot sends the whisper through `relayMessage` with `groupDirectReceivers: [that person]`, which is WhatsApp Web's own shape for a group direct send: the stanza is addressed to the group, only that participant's devices are encrypted for, and an empty `<enc type="skmsg">` stands in for the group sender key. Nobody else is named, so nobody else receives anything to decrypt. It appears in the group for the person whispered to, and for the owner.

The whisper text is prefixed with the name of the person who sent the command (`من <name>: <text>`), because it goes out from the bot's number and has to say who it is from.

Only the owner and the people he promoted in that group can whisper. If the person has left the group, cannot be encrypted for, or WhatsApp rejects the send, the owner gets one short Arabic line privately and nothing is posted to the group. It never falls back to a private message to that person: messaging people the bot only shares a group with is exactly what gets a number banned.

## Group calls

The bot must be a **member of the group** to join a group call, and the audio goes into the group call, so:

1. Add the bot's number to the group (any member can add it; admin approval may be needed).
2. In the group, send `شغل <song name>` (or `!play <words>`). The bot starts a group call in that group and streams into it.
3. `سكب` / `وقف` work the same as in a direct chat. Only one call at a time: a command from another chat moves the bot there.

If the bot is removed from the group while it is playing there, it hangs up and logs it. It does not need to be an admin, but it does have to stay in the group.

**Call links are the working group path.** `لينك` creates a call link with `createCallLink('audio')`, posts it in the chat, joins it with `joinCallLink`, and streams the queue into it; anyone who taps the link joins the same call. The waiting room is switched off with `setApprovalRequired(false)`, and if WhatsApp still holds anyone, the bot admits everyone who knocks.

**Known blocker:** WhatsApp refuses a group call started from a linked device on some accounts with `group offer rejected with error 427`. That is the server's answer, not a bug in this code; see [Baileys #3073](https://github.com/WhiskeySockets/Baileys/issues/3073) and [Wupp #307](https://github.com/hanzalaramz/Wupp/issues/307). Direct calls and call links are not affected. Until WhatsApp allows it for the account, use a direct call, or the owner starts the group call on his phone and the bot joins a call link.

## First test call

1. Start the bot and wait for `[wa] connected`.
2. Put one short file in `media/`, for example `media/test.mp3`.
3. From your phone, message the bot number: `شغل test` (or `!play test`).
4. Your phone rings from the bot's number. Answer it.
5. The log shows `[call] active: audio is going into the call now` and then `[queue] playing test.mp3`.
6. When the file ends the bot hangs up (unless `AUTO_HANGUP_WHEN_QUEUE_EMPTY=false`).

## Deploy on Railway

Railway's free plan is enough to start: no card, $5 of usage a month, 0.5 GB RAM, one 0.5 GB volume, and a service only sleeps after several minutes **without outbound traffic**, so a bot holding a WhatsApp connection stays awake.

1. Create a project on [railway.com](https://railway.com) and choose **Deploy from GitHub repo**, pointing at this repo. The `Dockerfile` is picked up automatically.
2. Add a **volume** to the service and mount it at `/data`. The image already points `AUTH_DIR` at `/data/auth`, so the pairing survives restarts and redeploys.
3. Add the variables under **Variables**: `BOT_NUMBER`, `OWNER_NUMBER` (and `TARGET_NUMBER` if it differs).
4. Deploy, open the logs, and pair with the code as above.
5. To add songs, copy them into the service's `/app/media` folder: either commit them to the repo and add a `COPY media ./media` line to the Dockerfile, or copy them straight into the volume with `railway volume browse` / `railway ssh` and set `MEDIA_DIR=/data/media`.

Notes:

- If Railway shows your account as a **Limited Trial** (not verified through GitHub), outbound network access is restricted to a few ports. The call's media link needs UDP, so verify the account at railway.com/verify before blaming the code.
- Deploys that remount a volume cause a few seconds of downtime, so the call in progress ends. Pairing is kept.

## Troubleshooting

| What you see | What it means |
| --- | --- |
| `[pair] no session saved and BOT_NUMBER is not set` | Set `BOT_NUMBER` and restart. |
| The code is rejected on the phone | It expired (about two minutes). Restart the bot for a fresh one. |
| `[call] not answered within 45s` | Nobody picked up, or the number cannot receive WhatsApp calls. Raise `CALL_ACTIVE_TIMEOUT_MS` if you need more time. |
| `[call] ... (media failed: ...)` | The media link to WhatsApp's relay did not come up: usually blocked UDP on the host, or a relay quirk. Check the host's network first. |
| `[player] error: ... ffmpeg` | `ffmpeg` is missing from the PATH, or the file cannot be decoded. |
| `[wa] connection closed (401)` | The session was logged out. Delete `AUTH_DIR` and pair again. |
| Nothing happens on `!play` | The message did not come from `OWNER_NUMBER`. Check the digits, international form, no `+`. |

## Limits and risks

- **Ban risk.** WhatsApp treats unofficial clients as a Terms of Service violation and can ban the number, temporarily or permanently. Use a number you can lose, and do not use your main number.
- Group calls are wired up (`placeGroupCall`), but a WhatsApp group call holds 32 people at most, and the bot has to be a member of the group.
- `baileys-voip` is new (0.1.x, December 2026). If a call fails to connect, update the package first: relay fixes are landing every few days.
- **YouTube blocks data-centre IPs.** From a server, YouTube usually answers a search with "Sign in to confirm you're not a bot", so the bot falls back to SoundCloud, which works. Adding cookies would fix YouTube but ties the bot to an account, so it is not done yet.
- A search streams; it does not download. Skipping or stopping kills `yt-dlp` and FFmpeg for that track.

## Layout

```
index.js        WhatsApp socket, pairing, command routing, group events
access.js       who may command the bot: owner, promoted people, group admins
perms.js        per-group promotions, stored on the volume
dj.js           one call, one audio player, the queue
commands.js     command parsing and replies
queue.js        the queue, the media folder, Arabic-aware name matching
yt.js           yt-dlp: links, searches, and the plain-words failure reasons
audio.js        the FFmpeg chain: loudness normalisation, limiting, PCM out
whisper.js      group whispers: the quoting proto, the waiting whisper and the failure wording
groupSettings.js the per-group switches and the kicked list, kept on the volume
stickers.js     photo and video to WebP stickers with ffmpeg
menu.js         the menu's sections, as text, as list rows and as buttons
config.js       environment variables
logger.js       timestamped log lines
queue.test.js   tests for the queue, the command parser and the Arabic replies
yt.test.js      tests for link checks and the failure wording
perms.test.js   tests for promotions, persistence and the owner-only commands
volume.test.js  tests for the volume commands and their limits
whisper.test.js tests for whisper parsing, quoting and failure wording
```
