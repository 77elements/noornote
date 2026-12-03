# Release Notes 2.0.0 (Compact)

## NoorNote 2.0: the new NoorNote

- Completely redesigned app: a brand-new, fully customizable interface where every feature is an object you can show, hide or rearrange into workspaces. NoorNote loads only what you choose to use. Features you don't need stay completely off: no RAM, no relay traffic, no background activity. New composer, unified controls, hide/unhide animations and a fresh theme lineup with Sorbet Sunrise as the new default.

## New Features

- Reply to reactions: comment threads directly on reaction emojis (NIP-22).
- Suspected Spam tab: spam bots are auto-detected, can be muted with one tap ("Not spam" whitelists) and cleared in bulk.
- Faces: profile recognition returns as a built-in object (formerly an addon).
- New themes: Sorbet Sunrise (default), Ember Noir, Petrol Bloom, Sea Salt, Orchid Cream, Perfume Drift, applied before first paint with no color flash on start.
- Relay list consent: NoorNote asks before adopting a relay list published by another client.
- Profile badges (NIP-58) are now rendered with their issuer's name.
- A few more accounts added for the welcome timeline.

## Improvements

- Bookmarks resolve faster via relay hints; mention chips self-heal with fresh profile data.
- Smarter follows view: progressive loading, cached mutual checks, reworked sorting and private petnames setting.
- Mini live stream player resumes where you left off after an app reload.
- Wallet widget shows the live wallet connection state.

## Bug Fixes

- Fixed: NIP-46 signer publishing storms; relay list pollution; desktop white screen on reload.
- Fixed: playlist playback reliability; oversized videos breaking the timeline layout; modal sizing and centering.
- Fixed: hashtag search subscribe button, self-repost hiding (timeline only), toasts in light themes.
