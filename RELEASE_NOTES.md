# Release Notes 2.0.7 (compact)

## New
- Sound events: NoorNote now talks back - a soft ocean drone for relay subscriptions, a crackle on every storage write, blips for relay fetches and logins, thunder for zaps. Balanced and clearly labeled.

## Fixes
- Relays: URLs are normalized in one central place (no more duplicate slash variants or redundant consent prompts), the consent dialog handles the whole list in one pass, and the live guard names unreachable relays by name or offers a direct republish when only the published list copy is outdated.
- Sounds work reliably in packaged desktop builds and wait for the audio context to unlock.
- A missing Amber signer app shows a clean error instead of crashing; the brand watermark hides on the Daily Ayah tab only.
