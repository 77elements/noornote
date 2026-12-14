# NoorNote

**NoorNote** (Arabic: نور, meaning "light") is a client for [Nostr](https://nostr.com), the decentralized social protocol.

<!-- desc-sync:intro -->
A slim yet feature rich Nostr client for Web, Desktop and Android that doesn't rely on any Google services, under an open source license.

It is built modular: every feature area is an object you can show, hide and arrange to fit your needs, and what you don't use stays completely unloaded, keeping NoorNote lightweight on any hardware, from a budget phone to a full desktop. The look and layout are customizable too, and the coverage goes far past the social media side into the wider Nostr ecosystem. Great for Nostr newbies as well as advanced users.

**Available as [Web App](https://noornote.app), [Desktop App (Linux & macOS)](https://noornote.app/download/) and Android App (on [Zapstore](https://zapstore.dev)).** Windows is not officially supported.
<!-- /desc-sync:intro -->

## Features

### Object-based Focus UI

NoorNote's interface is organized around **objects**: every feature lives in its own object on the Start View. Visible means active, hidden means off. The point is resource discipline: hidden objects load nothing (no timers, no relay subscriptions), so RAM usage, background activity and relay load only ever cover what you are actually looking at. The code of optional features stays out of the app bundle until you open them.

Two principles drive this architecture:

- **Focus Principle** — background machinery runs only for the object you currently have open, plus its direct dependencies. What you are not looking at stays completely silent.
- **Inventory Principle** — what the Start View displays is allowed to run: the overview's live indicators and sidebar widgets are entitled by being visible, never by being open.

### Objects

**Communication & Social**

| Object | What it does |
|--------|--------------|
| **Social Media** | Follow your network: notes, reposts, quotes, polls, zaps and comments |
| **Messages** | Encrypted private conversations (NIP-17 + legacy NIP-04) with rich content: links, media, mentions and quoted notes |
| **Group Chats** | Group chat integration — notifies you when something new happens in your group chats (NIP-29 relay groups and Armada communities) |
| **Notifications** | Likes, zaps, reposts, mentions, replies and article notifications — with drag & drop priorities |
| **Profile** | Your Nostr identity with profile editor and badge collection |
| **Search** | Spotlight-style search by event, username, npub and full text (CMD+K / CTRL+K), with browsing history and in-user search |

**Content & Media**

| Object | What it does |
|--------|--------------|
| **Articles** | Read and write NIP-23 long-form articles; Nostr references and note embeds render inside |
| **Media** | NIP-68 picture posts and NIP-71 video with multi-image grids and EXIF stripping |
| **Live Streams** | Watch NIP-53 live streams inline via HLS and zap the streamer directly |
| **Marketplace** | Browse and publish NIP-99 classified listings with tag filters and image carousels |
| **Recipes** | Browse recipe packs from Zap Cooking |
| **Tribes** | Custom user groups with dedicated timeline tabs |

**Lists & Organization**

| Object | What it does |
|--------|--------------|
| **Bookmarks** | Drag-and-drop bookmark folders with lists — for notes and any URL, like in a browser |
| **Follows** | Your follow list with mutual badges and Zap In/Out stats; mutual change alerts |
| **Muted** | Muted users and threads — say bye to hell threads |
| **Follow Packs** | Discover and share curated lists of Nostr users to follow |
| **Custom Emojis** | Render NIP-30 custom emojis (incl. animated GIFs) from any author and upload your own pack |
| **Badges** | Create NIP-58 reputation badges, award them and accept or decline awards |
| **Calendar** | NIP-52 calendar events with grid views, RSVPs, ICS export, recurring events and booking |
| **Faces** | Visual cues when people you follow change their name or avatar |

**Tools & Utilities**

| Object | What it does |
|--------|--------------|
| **Note taking** | Private end-to-end-encrypted Markdown notebook (checklists, labels, colors, pins, reminders, archive) synced across your devices via Nostr |
| **Scheduled Posts** | Schedule notes and articles for later — via a hold-and-forward service, no private keys leave your device |
| **Analytics** | See who liked, reposted, quoted, replied or zapped any of your notes |
| **Follower Alerts** | Get notified when someone new follows you, with verification that keeps it free of false positives |
| **Hashtag Alerts** | Subscribe to any hashtag or word and get notified on matching posts |
| **Word Filter** | Hide notes containing specific words from all timelines |
| **Bulk Delete** | Remove many of your own posts at once by time range, with wide relay broadcast |
| **Feedback Board** | Public Kanban board for feature requests and bug reports |
| **Wallet Balance** | Your Lightning wallet balance in the sidebar with fiat conversion |
| **BTC Price** | Live Bitcoin price in the sidebar |
| **Nostr Majlis** | Islamic companion: prayer times, prayer and holiday reminders, community dhikr |

Lists (follows, bookmarks, mutes) are stored locally first with an explicit **Sync to Relays** action — you decide what leaves your device.

### More highlights

- **Beginner-friendly onboarding** - Step-by-step profile setup with guided explanations, first follows via [calle's Follow Packs](https://github.com/callebtc/following.space), and Lightning wallet setup with [Rizful](https://rizful.com)
- **Custom Bookmarks** - Bookmark any URL, just like in a browser
- **Quoted reposts** - Shown in note's replies
- **Article notifications** - Get notified on new articles per user
- **Thread mention alerts** - Get notified when someone replies to a note you were mentioned in
- **Local list backups** - Never lose your follows, bookmarks, mutes, or tribe members
- **Multiple NIP-05 support** - Add multiple verified addresses to your profile
- **Image reposts** - Share images with automatic source attribution
- **Notification priorities** - Drag & drop to customize notification order
- **Hijri calendar** - Islamic date display alongside Gregorian dates
- **Relay browsing** - Filter timeline to show content from specific relays
- **Time Machine** - Jump to any date range in your timeline with the built-in date picker
- **Broadcast delete** - Deletion requests are broadcast across 1400+ relays through a persistent, resumable queue (survives reloads and restarts) for thorough removal
- **Silent Zaps** - Send anonymous zaps signed with a throwaway ephemeral key — your npub never appears on the kind:9734 request, recipient and onlookers see "Someone silently zapped"
- **EXIF stripping** - Strip GPS location, timestamps and camera fingerprints from photos before upload, in three selectable privacy levels — so a shared picture never leaks where or how it was taken
- **Multi-account** - Keep several identities and switch with one tap (full in-app on Desktop and Android; NIP-46 bunker accounts on every platform), with strict per-account isolation of settings and data
- **13 color themes** - Sorbet Sunrise, Noor jadīd, Deep Purple, Code Bunker, Soft Lilac, T-Low, Neon Harley, Wake up Neo, Ember Noir, Petrol Bloom, Sea Salt, Orchid Cream, Perfume Drift
- **Font size controls** - Adjustable text size with persistent preference
- **Opt-in client tag** - Choose whether your posts identify NoorNote as the publishing client

and many features more.

## Get Started

**Web:** [noornote.app](https://noornote.app) — no install needed, use with a browser extension like [Sidecar](https://chromewebstore.google.com/detail/sidecar-a-classy-nostr-si/moimlikilhheabdafocpmneehpblhiln)

**Desktop:** macOS and Linux downloads on [Releases](https://github.com/77elements/noornote/releases)

### macOS Note

Since the app is not signed, macOS will show an error ("app is damaged"). Run this in Terminal after installation:

```bash
xattr -cr /Applications/Noornote.app
```

## Screenshots

<table>
  <tr>
    <td><img src="https://mslmdvlpmnt.com/img/noornote/01-start-view-desktop.webp" alt="Start View"></td>
    <td><img src="https://mslmdvlpmnt.com/img/noornote/02-start-view-desktop.webp" alt="Start View"></td>
  </tr>
  <tr>
    <td><img src="https://mslmdvlpmnt.com/img/noornote/03-tl-view-desktop.webp" alt="Timeline"></td>
    <td><img src="https://mslmdvlpmnt.com/img/noornote/05-av-view-desktop.webp" alt="Articles"></td>
  </tr>
  <tr>
    <td colspan="2"><img src="https://mslmdvlpmnt.com/img/noornote/06-mv-view-desktop.webp" alt="Media"></td>
  </tr>
  <tr>
    <td><img src="https://mslmdvlpmnt.com/img/noornote/07-lsv-view-mobile.webp" alt="Live Streams (mobile)"></td>
    <td><img src="https://mslmdvlpmnt.com/img/noornote/08-mpv-view-mobile.webp" alt="Marketplace (mobile)"></td>
  </tr>
  <tr>
    <td colspan="2"><img src="https://mslmdvlpmnt.com/img/noornote/themes.webp" alt="13 color themes"></td>
  </tr>
</table>

## Privacy & Security

- **No tracking** - Zero analytics, no data collection
- **Local-first lists** - Follows, bookmarks, and mutes are stored locally with optional relay sync
- **Encrypted local storage** - Sensitive data (NWC string) stored in encrypted local files; your nsec lives in a dedicated key signer (Amber, Web Signer or [NoorSigner](https://github.com/77elements/noorsigner/) on Desktop)
- **No false anonymity** - NoorNote makes sure the client itself reveals nothing about you (no client tag by default, no device/OS fingerprint, no analytics). It does not, and no Nostr client can, make you anonymous: your key is your identity, and your OS still sees your plaintext and IP.
- **No bundled Tor/VPN, on purpose** - An in-app proxy toggle would create a false sense of safety on a platform we don't control, and real anonymity is a whole-system discipline (Tails/Whonix level), not a checkbox. If you want IP-level privacy, run a system-wide VPN or Tor yourself; NoorNote routes through it transparently. If you want **full anonymity, that is on you, end to end**: from the OS stack down to your online behavior. No single switch and no single tool can deliver it.

## Troubleshooting

If the app misbehaves or crashes, check the diagnostic logs. **Settings → Export Logs** creates a ZIP of everything (also works on Web and Android).

| System | Log Location |
|--------|--------------|
| Desktop (Linux & macOS) | `~/.noornote/{npub}/logs/` (JSONL, one file per area, kept 60 days) |
| Android | App storage directory |
| Web | In-app: Settings → Export Logs |

## Login Options

| Method | Platform | Security | Convenience |
|--------|----------|----------|-------------|
| [NoorSigner](https://github.com/77elements/noorsigner) | Desktop | High | High |
| NIP-07 Browser Extension (e.g. Sidecar) | Web | High | High |
| [Amber](https://github.com/greenart7c3/Amber) (NIP-55) | Android | High | High |
| NIP-46 Remote Signer | All | High | Medium |
| Local key entry (nsec, encrypted on disk) | All | Medium | High |

**Desktop:** Use NoorSigner for best security and convenience.
**Web:** Use a NIP-07 browser extension like Sidecar.

## NIPs Supported

| NIP | Description | Kind(s) |
|-----|-------------|---------|
| [NIP-01](https://github.com/nostr-protocol/nips/blob/master/01.md) | Basic protocol (notes, profiles) | 0, 1 |
| [NIP-02](https://github.com/nostr-protocol/nips/blob/master/02.md) | Follow list + public petnames | 3 |
| [NIP-04](https://github.com/nostr-protocol/nips/blob/master/04.md) | Encrypted DMs (legacy) | 4 |
| [NIP-05](https://github.com/nostr-protocol/nips/blob/master/05.md) | DNS-based verification | - |
| [NIP-07](https://github.com/nostr-protocol/nips/blob/master/07.md) | Browser extension signing | - |
| [NIP-09](https://github.com/nostr-protocol/nips/blob/master/09.md) | Event deletion | 5 |
| [NIP-10](https://github.com/nostr-protocol/nips/blob/master/10.md) | Reply threading | - |
| [NIP-17](https://github.com/nostr-protocol/nips/blob/master/17.md) | Private Direct Messages | 13, 14, 1059, 10050 |
| [NIP-18](https://github.com/nostr-protocol/nips/blob/master/18.md) | Reposts & generic reposts | 6, 16 |
| [NIP-19](https://github.com/nostr-protocol/nips/blob/master/19.md) | bech32 encoding (npub, nsec, note, nevent, naddr) | - |
| [NIP-21](https://github.com/nostr-protocol/nips/blob/master/21.md) | `nostr:` URI scheme | - |
| [NIP-22](https://github.com/nostr-protocol/nips/blob/master/22.md) | Comments | 1111 |
| [NIP-23](https://github.com/nostr-protocol/nips/blob/master/23.md) | Long-form content (articles + drafts) | 30023, 30024 |
| [NIP-24](https://github.com/nostr-protocol/nips/blob/master/24.md) | Extra metadata fields and tags (banner, website, lud16, etc.) | - |
| [NIP-25](https://github.com/nostr-protocol/nips/blob/master/25.md) | Reactions | 7 |
| [NIP-27](https://github.com/nostr-protocol/nips/blob/master/27.md) | Text note references | - |
| [NIP-29](https://github.com/nostr-protocol/nips/blob/master/29.md) | Relay-based groups (Group Chats object — activity alerts for your NIP-29 groups) | 9, 11, 39000, 10009 |
| [NIP-30](https://github.com/nostr-protocol/nips/blob/master/30.md) | Custom emojis (incl. animated GIFs) | 30030 |
| [NIP-31](https://github.com/nostr-protocol/nips/blob/master/31.md) | Alt text for events (fallback description on unsupported kinds) | - |
| [NIP-32](https://github.com/nostr-protocol/nips/blob/master/32.md) | Label tags (read: `["L","rrule"]`/`["l",…]` recurrence labels on NIP-52 calendar events; `["L","pub.ditto.trends"]`/`["l","#e"]` trending-post labels on the Trending object) | 1985 |
| [NIP-33](https://github.com/nostr-protocol/nips/blob/master/33.md) | Parameterized replaceable events (addressable coordinates for articles, live streams, badges, follow packs, Zapstore apps, …) | 30023, 30030, 30311, 30009, 39089, 32267, 30617, 30402, 31922, 31923, 31924 |
| [NIP-34](https://github.com/nostr-protocol/nips/blob/master/34.md) | Git on Nostr (lightweight cards linking to gitworkshop.dev) | 1617, 1618, 1619, 1621, 1630, 1631, 1632, 1633, 30617 |
| [NIP-36](https://github.com/nostr-protocol/nips/blob/master/36.md) | Content warnings (NSFW) | - |
| [NIP-38](https://github.com/nostr-protocol/nips/blob/master/38.md) | User statuses (general status line on profiles) | 30315 |
| [NIP-40](https://github.com/nostr-protocol/nips/blob/master/40.md) | Expiration timestamps (disappearing DMs) | - |
| [NIP-42](https://github.com/nostr-protocol/nips/blob/master/42.md) | Authentication of clients to relays | 22242 |
| [NIP-44](https://github.com/nostr-protocol/nips/blob/master/44.md) | Encrypted payloads (modern encryption) | - |
| [NIP-46](https://github.com/nostr-protocol/nips/blob/master/46.md) | Remote signing (bunker://) | 24133 |
| [NIP-47](https://github.com/nostr-protocol/nips/blob/master/47.md) | Nostr Wallet Connect | 23194, 23195 |
| [NIP-50](https://github.com/nostr-protocol/nips/blob/master/50.md) | Search (NIP-50 `sort:hot` trending query on the Trending object) | - |
| [NIP-51](https://github.com/nostr-protocol/nips/blob/master/51.md) | Lists (bookmarks, mutes, private follows, tribes) | 10000, 30000, 30003 |
| [NIP-52](https://github.com/nostr-protocol/nips/blob/master/52.md) | Calendar Events (Calendar object: grid views, event cards, RSVPs, ICS export) | 31922, 31923, 31924, 31925 |
| [NIP-53](https://github.com/nostr-protocol/nips/blob/master/53.md) | Live Activities (inline HLS player for live streams + chat input) | 1311, 30311 |
| [NIP-55](https://github.com/nostr-protocol/nips/blob/master/55.md) | Android signer application (Amber) | - |
| [NIP-56](https://github.com/nostr-protocol/nips/blob/master/56.md) | Reporting | 1984 |
| [NIP-57](https://github.com/nostr-protocol/nips/blob/master/57.md) | Zaps | 9734, 9735 |
| [NIP-5A](https://github.com/nostr-protocol/nips/blob/master/5A.md) | Static websites (nsites) — manifest notice card with gateway link (root sites + named sites, kind 35128 shared with Satellite Earth, told apart by `path` tags) | 15128, 35128 |
| [NIP-60](https://github.com/nostr-protocol/nips/blob/master/60.md) | Lightning wallet balance display (NWC) | 23194, 23195 |
| [NIP-59](https://github.com/nostr-protocol/nips/blob/master/59.md) | Gift Wrap (used by NIP-17 DMs) | 1059 |
| [NIP-11](https://github.com/nostr-protocol/nips/blob/master/11.md) | Relay information document — relay rate-limit accounting (`limitation.max_reqs`) for the relay health layer | - |
| [NIP-65](https://github.com/nostr-protocol/nips/blob/master/65.md) | Relay list metadata | 10002 |
| [NIP-68](https://github.com/nostr-protocol/nips/blob/master/68.md) | Picture events; user annotations in images (`annotate-user` in `imeta`) | 20 |
| [NIP-58](https://github.com/nostr-protocol/nips/blob/master/58.md) | Badges | 8, 30009, 10008, 30008 |
| [NIP-71](https://github.com/nostr-protocol/nips/blob/master/71.md) | Video events (incl. addressable variants) | 21, 22, 34235, 34236 |
| [NIP-73](https://github.com/nostr-protocol/nips/blob/master/73.md) | External content IDs (podcast shows & episodes, web pages) | - |
| [NIP-78](https://github.com/nostr-protocol/nips/blob/master/78.md) | Application-specific data (incl. private encrypted petnames) | 30078 |
| [NIP-84](https://github.com/nostr-protocol/nips/blob/master/84.md) | Highlights | 9802 |
| [NIP-88](https://github.com/nostr-protocol/nips/blob/master/88.md) | Polls | 1068, 1018 |
| [NIP-89](https://github.com/nostr-protocol/nips/blob/master/89.md) | App handlers (per-post `client` tag pointing to a kind 31990 handler, published via `/publish-nip --app`) | 31990 |
| [NIP-92](https://github.com/nostr-protocol/nips/blob/master/92.md) | Media attachments (`imeta` tags) | - |
| [NIP-94](https://github.com/nostr-protocol/nips/blob/master/94.md) | File metadata events in the timeline | 1063 |
| [NIP-96](https://github.com/nostr-protocol/nips/blob/master/96.md) | HTTP file storage | - |
| [NIP-98](https://github.com/nostr-protocol/nips/blob/master/98.md) | HTTP auth | 27235 |
| [NIP-99](https://github.com/nostr-protocol/nips/blob/master/99.md) | Classified listings (marketplace) | 30402 |
| [NIP-100 (draft)](https://github.com/vivganes/kanbanstr/blob/main/NIP-100.md) | Multi-user Kanban boards (Feedback Board object, kanbanstr-compatible) | 30301, 30302 |

**Other event kinds** (not tied to a numbered NIP — community specs, third-party APIs, NoorNote-internal):

- **Blossom upload auth** — kind `24242`, signed-event upload authorization for [Blossom](https://github.com/hzrd149/blossom)-style media servers
- **Blossom server list** — kind `10063` (BUD-03): a user's preferred Blossom media servers; read when resolving upload targets and `blossom:` URIs
- **Capability profile** — kind `30817`, community-authored "NIP"-style capability profile, published via `/publish-nip` (Markdown body + `k`-tags listing supported kinds)
- **Zap request in event description** — kind `9798` (relay-controlled): some events embed a NIP-57 zap request in their description field; NoorNote reads it when rendering zap context (analytics, notification details)
- **Booking availability config** — kind `30078` (NIP-78 application-specific data, `d=noornote-booking`), public JSON config for the calendar booking feature: weekly availability rules, slot length, buffer, lead time, bookable window and vacation ranges. Bookable slots themselves are regular kind `31923` calendar events (`t=booking`); bookings are accepted kind `31925` RSVPs, and the guest sends the host a NIP-17 DM with the summary
- **Follow Packs** — kind `39089`, used by the Follow Packs object and [calle's Follow Packs](https://github.com/callebtc/following.space)
- **Curation sets / Recipe Packs** — kind `30004` (NIP-51 article curation set): `title`/`description`/`image` metadata plus `a`-tag references to addressable items. [Zap Cooking](https://zap.cooking) publishes these as "Recipe Packs" referencing kind `30023` recipes via `a` tags; rendered as a collection card (cover, title, description, item count, external link), with the referenced items listed in the note view
- **Bookmark lists / Playlists** — kind `30003` (NIP-51 categorized bookmark list — the same kind NoorNote's own bookmark folders use): `title`/`d` metadata plus `e`/`a`/`r` item references. Third-party clients publish playlists on it — [ZapTrax](https://zaptrax.nostr.band) tracks travel as `r`-tag audio URLs with `track-title`/`track-artist`/`track-image`/`track-duration` companion tags; rendered as a card with an inline player (click a track row to play), plain bookmark sets as a summary card (title + item count)
- **NIP-52R Recurring Calendar Events** — kinds `31922`/`31923` with `["L","rrule"] ["l","<RRULE>"]` label tags (draft addendum to NIP-52, reference implementation [formstr-hq/nostr-calendar](https://github.com/formstr-hq/nostr-calendar)); NoorNote expands RRULE occurrences client-side in the Calendar object grid
- **Private calendar (NIP-52E draft, Form\*)** — kind `32678` (private calendar event), kind `32679` (recurring variant): NIP-44-encrypted payload with a one-time view key; kind `32123` self-encrypted private calendar list; kind `32069` view-key-encrypted private RSVP. Only ciphertext is visible on relays — readable by NoorNote and Form\* Calendar.
- **Calendar invitation gift wraps** — kind `1059` (with `["k","1052"]` classifier tag) and legacy kind `1052`: NIP-59 wraps carrying the private-event ref + view key for invited participants (Form\* NIP-52E invitation flow)
- **Podcast Episodes** — kind `30054`, podcast draft NIP episode metadata (`title`, `audio`, `image`, `duration`, `episode`/`season` tags; shownotes in content), published by podcast clients like Nostr Compass; rendered as a podcast card with inline player
- **Music Tracks** — kind `36787`, and **Music Playlists** — kind `34139` (podtunes/nostria convention): addressable track and playlist metadata (`title`, `audio`, `cover`, `duration`, `track`/`ref` tags). Rendered as cards with the shared inline player; playlists resolve their track references lazily via the quote pipeline. Display-only — NoorNote does not author music events.
- **Zapstore Apps** — kind `32267`, app metadata for [Zapstore](https://zapstore.dev/) listings
- **Communikeys community definition** — kind `32222` ([Communikeys](https://github.com/chebizarro/nostrc) community spec, used by BudaBit/Flotilla): self-contained community metadata (`name`, `description`, `picture`, `website`, `r` relays, permission blocks); rendered as a community card. Display-only — NoorNote does not author community definitions
- **Zapstore Release Artifacts** — kind `30063`, release artifact metadata for Zapstore apps
- **Polls (legacy / Pollerama)** — kind `6969`, alternative poll format predating NIP-88
- **Primal Cache `USER_PROFILE_INFO`** — kind `10000105`, consumed from Primal's caching relay for `time_joined` lookup on profile pages
- **Mutual changes (NoorNote-internal)** — kind `99001`, synthesized for notifications when someone follows or unfollows you. Not published to relays.
- **Follower changes (NoorNote-internal)** — kind `99002`, synthesized for the Follower Alerts object when someone new follows you. Not published to relays.
- **Community dhikr activity (NoorNote-internal)** — kind `99003`, synthesized for the Nostr Majlis object to notify about new dhikr rounds, significant commits and reached goals. Not published to relays.
- **Pinned post** — kind `10001` (de-facto standard, used by several clients): replaceable event holding the id of one of the user's own notes, pinned to the top of their profile; read for display, published on pin/unpin
- **Bookmark list (legacy)** — kind `10003`, NIP-51 legacy bookmark list (read for migration; new bookmarks go in kind `30003`)
- **Ditto geocache** — kind `37516`, proprietary [Ditto](https://ditto.pub) feature with no NIP; rendered as a notice with an "open in Ditto" link instead of broken output
- **Satellite Earth site page** — kind `35128` / kind `35129`, proprietary [Satellite Earth](https://satellite.earth) events (NAP protocol: 35128 site settings, 35129 site page); rendered as a notice card linking to the naddr on njump. Kind `35128` is shared with NIP-5A named-site manifests — NoorNote tells them apart by the NIP-5A-mandatory `path` tags
- **Armada community invite** — kind `33301`, [Concord CORD-05](https://github.com/concord-protocol/concord) encrypted-community invite bundle (addressable, content NIP-44-encrypted). Recognised inside note text via `armada.buzz/invite/<naddr>#<fragment>` URLs and bare `nostr:naddr1…` quotes; when the URL fragment is present, the public preview (community name, icon, channel count) is decrypted locally and rendered as an invite card with an "Open in Armada" action.
- **Gated premium note (Fanfares / NIP-108-2.0)** — kind `1` with `encrypted` (AES-256-GCM) and `price` (sats) tags; NoorNote detects these Fanfares-style gated notes (NIP-108-2.0 evolution) and renders a gated card instead of recursing into the encrypted payload.
- **Feedback Board (NIP-100 draft)** — kinds `30301` (Kanban board definition, owned by the developer account, `d=noornote-feedback`) and `30302` (Kanban card / ticket, published by its author and referenced to the board via the `a` tag). Power the Feedback Board object's public Kanban board (To Do / In Progress / Done), compatible with [kanbanstr](https://github.com/vivganes/kanbanstr) and other NIP-100 clients; status moves, edits and archiving are card republishes with the same `d` tag (NIP-100 fold semantics), comments are NIP-22 kind `1111` events. Each action also sends the other side a NIP-17 DM pointing back to the board.
- **SNO — Simple Nostr Objects** — kind `33331`, [DECK-0003](https://github.com/arkin0x/cyberspace) community draft (sender tool: snocrash.art): self-contained 3D model in the event content (integer-lattice vertices, palette colours, triangle faces; `solid`/`points`/`lines` modes). Rendered with NoorNote's own Canvas-2D viewer (drag to rotate, wheel to zoom) — display-only, no authoring.

## Build from Source

Complete guide for building NoorNote (Web, Desktop, Android) and NoorSigner from source.

### System Requirements

**All Platforms:**
- Bun latest (install via [bun.sh](https://bun.sh))
- Node.js 22+ (for `electron-builder`)
- Go 1.24+ (only if you also build NoorSigner from source — Desktop only)

**Android (additional):**
- Android Studio + Android SDK (`ANDROID_HOME` env var set)
- JDK 21

**Linux Desktop note:** `bun install` has a known bug with platform-specific optionalDependencies (rollup, esbuild). On Linux use `npm install --legacy-peer-deps` instead of `bun install`.

### Step 1: Clone

```bash
git clone https://github.com/77elements/noornote.git
cd noornote
bun install   # or: npm install --legacy-peer-deps  (Linux)
```

### Step 2: Build NoorSigner (Desktop only)

NoorNote bundles the [NoorSigner](https://github.com/77elements/noorsigner) daemon as a sidecar binary. Skip this step if you're only targeting Web or Android.

```bash
git clone https://github.com/77elements/noorsigner.git ../noorsigner
cd ../noorsigner
go build -o noorsigner -ldflags="-s -w" .
cd ../noornote

# Copy into the platform folder Electron expects
mkdir -p binaries/$(uname -s | tr A-Z a-z)-$(uname -m | sed 's/x86_64/x64/' | sed 's/aarch64/arm64/')
cp ../noorsigner/noorsigner binaries/*/
```

### Step 3: Web build (Vite)

```bash
bun run dev    # http://localhost:3000 — vanilla web app, no Electron
```

Production:
```bash
bun run build  # outputs to dist/
```

### Step 4: Desktop (Electron)

Officially supported targets:
- **macOS** Apple Silicon (arm64) — Intel macs are not built by CI
- **Linux** x64 and arm64

In one terminal:
```bash
bun run dev
```
In another terminal:
```bash
bun run electron:dev   # launches Electron pointing at the Vite dev server
```

Production build:
```bash
ELECTRON_BUILD=1 bun run build
npx electron-builder --mac --arm64        # macOS Apple Silicon
# or:
npx electron-builder --linux --x64        # Linux x64
npx electron-builder --linux --arm64      # Linux arm64
```

Artifacts land in `dist-electron/`: `.dmg` (macOS), `.deb` / `.AppImage` / `.tar.gz` (Linux). The same flow runs in CI via `.github/workflows/build-desktop.yml` on every `v*` tag.

### Step 5: Android (Capacitor)

> Android is **not** built by CI yet — APKs are produced locally only.

```bash
export ANDROID_HOME=~/Library/Android/sdk    # macOS
# or:
export ANDROID_HOME=~/Android/Sdk             # Linux

bun run build
npx cap sync android
cd android && ./gradlew :app:assembleRelease
```

The unsigned APK lands in `android/app/build/outputs/apk/release/`. See `.opencode/skills/apk/SKILL.md` for the full sign + zipalign + verify flow.

## Tech Stack

- **Frontend:** TypeScript, Vanilla JS, SASS
- **Desktop:** Electron
- **Android:** Capacitor
- **Nostr:** NDK (Nostr Dev Kit)
- **Build:** Vite — with build-time architectural gates (grid-only layout, style tokens, focus machinery, object principles)
- **Testing:** Vitest
- **Package Manager:** Bun

## License

MIT

## Links

- [Nostr Protocol](https://nostr.com)
- [Report Issues](https://github.com/77elements/noornote/issues)
