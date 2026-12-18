# Browser Capture

One-click client-side log collection for **Genesys Cloud**, **Cisco Finesse**, Webex/WebRTC softphones and other contact-center web apps. Works in **Google Chrome** and **Microsoft Edge** (Manifest V3).

Agents and support staff no longer need to open DevTools, tick “Preserve log”, export a HAR, copy the console and dig through `webrtc-internals` — they press **Start**, reproduce the issue, press **Stop**, and **Export** one ZIP.

<p>
  <img src="docs/popup.png" width="300" alt="Popup">
  <img src="docs/export.png" width="520" alt="Export page">
</p>

## Buttons

| Button | What it does |
|---|---|
| **● Start capture** | Starts recording the current tab (and its iframes / workers). |
| **■ Stop capture** | Stops recording. Logs stay saved until you clear them. |
| **+ Also capture this tab** | Adds another tab to a running capture (e.g. a pop-out window). |
| **Enable debug** | More detail — see table below. |
| **Disable debug** | Back to normal detail. |
| **↺ Reset to default** | Stops capture, turns debug off, restores any app debug flags. Logs are kept. |
| **⬇ Export logs** | Opens a summary page with quick triage and a **Download ZIP** button. |
| Clear captured logs | Deletes the stored logs. |

## What is captured

| Data | Normal | Debug |
|---|---|---|
| Console (log / info / warn / error / debug), uncaught exceptions, browser network & security messages | ✅ | ✅ + verbose browser messages |
| Network requests (headers, timing, status, errors, CORS / blocked reasons) | ✅ | ✅ + API response bodies |
| WebSocket frames (Genesys notifications, Finesse / CTI events, SIP over WS) | first 4 KB per frame | up to 256 KB per frame |
| WebRTC: PeerConnections, SDP offer/answer, ICE candidates & errors, state changes | ✅ | ✅ |
| WebRTC `getStats()` (loss, jitter, RTT, codec, selected path) | every 5 s, key stats | every 1 s, all stats |
| Microphone: `getUserMedia` results/errors, track mute / ended, device list changes | ✅ | ✅ |

WebRTC events that happened **before** Start was pressed (for example a call that was already up) are kept too.

## Export bundle (ZIP)

| File | Contents |
|---|---|
| `summary.txt` | Browser/version, time range, tabs, counts, WebRTC call summary, failed requests |
| `console.log` | Every console message from all frames, UTC timestamps |
| `network.har` | HAR 1.2 incl. WebSocket messages — import into DevTools, Fiddler, or the Google HAR analyzer |
| `websocket.log` | WebSocket traffic as readable text |
| `webrtc-events.log` | PeerConnection timeline with SDP, ICE, state changes, mic/device events |
| `webrtc-diagnosis.json` | Per-call verdict (PASS / WARN / FAIL) and likely cause |
| `webrtc-events.jsonl` | Standard log: one JSON line per event — `t`, `call`, `layer`, `event`, `detail` |
| `webrtc-stats.json` | Periodic `getStats()` samples |
| `raw-events.json` | Raw session + WebRTC events for tooling |

## WebRTC diagnosis

Each call gets a verdict and the likely cause, shown on the export page and in `summary.txt`.

| Layer | Checks |
|---|---|
| device | microphone denied, missing, or in use |
| session | SDP rejected (codec mismatch), call setup time, network drops > 5 s, signaling WebSocket closed near the drop (session expiry or token timeout) |
| ice | no path (all pairs failed, only local addresses gathered), ICE restarts; all candidate pairs kept while ICE is not connected |
| stun | no server-reflexive candidate, STUN errors |
| turn | 401/403 credential rejection, no relay candidate, media relayed (info) |
| dtls | handshake failed, stuck connecting > 10 s |
| media | connected but no audio in (one-way) or out |
| quality | loss > 1% warn / > 3% fail, jitter > 30 / 60 ms, round trip > 300 / 500 ms |

Run the tests with `npm test` (Node 20+).

## Install (Chrome or Edge)

1. Download this repo (**Code ▸ Download ZIP**) and unzip it, or `git clone` it.
2. Open `chrome://extensions` (Chrome) or `edge://extensions` (Edge).
3. Turn on **Developer mode**.
4. Click **Load unpacked** and pick the `browser-capture` folder.
5. Pin the extension to the toolbar.

For company-wide rollout, package with `scripts/package.sh` and publish to the Chrome Web Store / Edge Add-ons (private listing), or force-install with Group Policy / Intune.

## How to use

1. Open the app (Genesys Cloud, Finesse, …) in a tab.
2. Click the extension icon ▸ **Start capture**. (Optional: **Enable debug** for more detail.)
3. A bar saying *“Browser Capture started debugging this browser”* appears. **Leave it open** — clicking *Cancel* stops the capture.
4. Reproduce the problem.
5. **Stop capture** ▸ **Export logs** ▸ **Download ZIP**, then attach the ZIP to the ticket.

## Privacy

- Everything stays in the browser until **you** download the ZIP. Nothing is sent anywhere.
- **Redaction is on by default**: `Authorization`, `Cookie`, `Set-Cookie` and API-key headers, OAuth tokens in URLs and bodies, JWTs, passwords and TURN credentials are replaced with `[REDACTED]`.
- Turn redaction off in **Settings** only if support asks for an un-sanitized capture (SSO/token issues).
- The WebRTC hook is passive: it only reads state and never changes app behaviour. Data leaves the page only while a capture is running on that tab.

## Settings

- Redaction on/off
- WebRTC stats interval (normal / debug)
- WebSocket frame and body size limits
- Capture response bodies without debug mode
- **App debug flags** — optional `localStorage` keys that *Enable debug* sets on matching sites and *Disable debug / Reset* restore (format: `host-match | key | value`).

## Send to Redcell Ops (optional)

Off by default. To send call diagnoses to the Redcell Ops portal (NetLens › Calls):

| Step | Where |
|---|---|
| 1. Make an upload key | Portal: NetLens › Calls › Upload keys (shown once) |
| 2. Paste it | Extension: Settings › Redcell Ops (portal address defaults to `https://app.redcellops.net`) |
| 3. Send | Export page › **Send to Redcell Ops** |

- Sent per call: verdict, likely cause, findings, metrics and the event timeline (`webrtc-events.jsonl`, at most 1 MB a call).
- Not sent: console, network/HAR, WebSocket frames, SDP text, TURN user names and credentials, query strings. Only the page's origin (scheme and host) is sent, never the full address.
- Nothing is sent until you press the button. The key is stored in the extension's local storage and goes only to the portal address you saved.

## Tips

- **Finesse**: for logs across sign-outs, also use persistent logging at `https://<finesse-server>/desktop/locallog`.
- **Genesys Cloud**: run *Phone settings ▸ Run Diagnostics* during a capture to record the WebRTC test.
- The popup has a shortcut to `webrtc-internals` for live graphs.

## Limitations

- Cannot capture browser pages (`chrome://`, `edge://`, the extension stores).
- If DevTools is already attached by another debugger extension, close it and retry.
- The Genesys Cloud **desktop app** (Electron) is not a browser — use the in-app *Show Console* instead.

## Project layout

```
manifest.json          MV3 manifest (Chrome & Edge, version 125+)
background.js          service worker: chrome.debugger capture, storage, debug/reset logic
content/inject-main.js page-world hook for RTCPeerConnection / getUserMedia
content/bridge.js      relays page events to the service worker
popup/                 toolbar popup
export/                export + triage page, builds the ZIP
options/               settings page
lib/                   IndexedDB, redaction, HAR and ZIP helpers (no dependencies)
lib/diagnose.js        per-call WebRTC verdict and the JSONL event log
lib/portal.js          builds and sends the Redcell Ops upload (optional)
```
