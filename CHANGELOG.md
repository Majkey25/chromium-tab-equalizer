# Changelog

## 1.0.10 - 2026-12-29

- Apply a temporary built-in preset without loading saved profiles and custom presets.

## 1.0.9 - 2026-12-28

- Load large collections of site profiles and presets faster. Each tab still has independent EQ and compressor settings.

## 1.0.8 - 2026-12-27

- Keep local hosts such as constructor on temporary settings unless you explicitly save a site profile. You can also save and apply custom presets named constructor or toString.

## 1.0.7 - 2026-12-12

- Apply rapid mixer edits in order and save presets with the latest accepted settings.
- Restore the previous mix when a settings write fails. Stop streams left over from a failed start.
- Keep saved profiles and presets in sync across open views. Check tab sessions before removing profiles or replacing saved settings.

## 1.0.6 - 2026-10-22

- Serialize tab updates and recheck the current hostname before saving site settings.
- Coalesce pending navigation events and clean up closed tabs without restoring stale state.
- Reject settings imports above 2 MiB, 500 profiles or presets, or 253 characters per name while preserving existing saved settings.

## 1.0.5 - 2026-10-05

- Skip loading unrelated saved profiles when returning an existing active tab state.
- Add message-path coverage for active state, inactive fallback, configuration validation, and stopping a tab.
- In ten matched lab runs with 500 synthetic profiles, active-state retrieval median fell from 17.4 to 0.65 ms. This does not measure audio capture startup or listening quality.

## 1.0.4 - 2026-10-05

- Add privacy, local-data deletion, and free-use information, linked from Saved settings and included in releases.
- Clarify local audio and hostname processing in the README.

## 1.0.3

- Fixed built-in preset switching so a newly selected preset fully replaces EQ, preamp, and compressor values from the previous preset.
- Fixed Flat so it reliably clears preset-controlled audio changes while preserving live controls such as volume, mute, bypass, balance, mono, and limiter.
- Added regression coverage for switching between Bass Boost, Treble Boost, Night, and Flat.

## 1.0.2

- Replaced the framed toolbar icon with a frameless transparent five-fader design and regenerated all browser icon sizes.
- Added a high-contrast active Mute state with a red fill, speaker-off glyph, and explicit Muted label.
- Preserved the v1.0.1 section reset controls and existing audio behavior.

## 1.0.1

- Refreshed the extension branding and added section-level reset actions for Level, Equalizer, and Advanced controls while keeping the global Reset all control.

## 1.0.0 - release candidate

- Added explicit per-tab audio capture for Chrome and Brave using Manifest V3 `tabCapture` and an offscreen Web Audio engine.
- Added independent 0-200% volume, mute, bypass, ±12 dB preamp, 10-band EQ, balance, mono, compressor, and safety limiter controls.
- Added Flat, Bass Boost, Treble Boost, Vocal, and Night presets plus user presets.
- Added temporary per-tab state and optional per-hostname saved profiles.
- Added saved-profile and preset management plus validated JSON import/export.
- Added compact keyboard-accessible light/dark popup and options UI without telemetry or network services.
- Added deterministic ZIP packaging, SHA-256 checksums, unit tests, real unpacked-Chromium integration checks, and a mandatory manual audio smoke-test gate before the stable GitHub release.
