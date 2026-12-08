# Release Notes 2.0.6 (compact)

## New
- Relay guard: NoorNote now watches your relay configuration in two layers. First it checks your relay set for thin spots (fewer than 2 write or DM inbox relays), which is especially helpful for beginners running on a single default relay, and suggests curated relays you can add with one click. It also checks your configured relays live every 30 minutes (beta): unreachable relays are detected automatically, and a relay dead for 7 days in a row gets a replacement suggestion. (Toggle in Relay Settings, on by default.)

## Fixes
- The onboarding wizard uses the same principle: it finishes with verified, reachable relay sets. Steadier wizard navigation and corrected follow pack handling.
- The relay consent dialog shows your DM inbox relays correctly.
