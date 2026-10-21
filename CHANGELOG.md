# Changelog

## 6.6.0 (2026-10-21)

- New **🧹 Clean orphan lorebooks** button in the panel. It lists every chat that still exists (one request per character plus the group chat lists), finds the `FF4 VIR - …` lorebooks whose recorded chat is gone, shows the counts in a confirmation popup, saves the lorebooks about to be deleted as one JSON bundle under `user/files/ff4-vir-orphans-<timestamp>.json`, then deletes them and prunes their pin/recall/chat records from settings. Stale settings records for lorebooks that were already deleted are pruned too. The current chat's lorebook and lorebooks with no recorded chat are never touched.
- API: `window.ff4VirApi.scanOrphans()` / `cleanOrphans({ confirm, backup })`.

## 6.5.0 (2026-10-21)

### Fixes

- `settings()` no longer rebuilds the settings object on every call. Code that held a reference and then logged lost its write; the miss-counter reset after a parsed packet was lost that way, so the "VIR PRIORITY" reminder stayed on for good.
- The recovery reminder entry now follows the miss counter in the same turn (a miss turns it on, a parsed packet turns it off). **Remind AI** writes it too; before, with the legacy contract toggle off, the button did nothing.
- Pin/Unpin and `/vir-pin`, `/vir-park`, `/vir-recall` keep the characters currently on scene constant. They used to demote every unpinned on-scene card to keyword-only until the next packet.
- Quiet/background generations (summaries, image prompts) no longer burn recall turns.
- A successful sync whose only notes are "identity kept for X" is no longer labelled `ERROR:`; the recent-warnings list honours its 10-entry cap with the error line first.
- `ff4VirGetPicCopies` / `ff4VirGetScene` return nothing for a chat where VIR is disabled, so the image look lock no longer uses a disabled chat's cards.

### Panel

- **Template switch re-renders locally.** Changing the template (global, chat override or `/vir-template`) rewrites Detailed cards into the new shape from their stored fields, no AI call. Only a Compact/Standard card moving to a richer template keeps its badge and needs the AI 🔄; the badge tooltip says which.
- **AI 🔄 refresh goes through the identity lock** like a packet: locked face/body fields are kept (the toast says so) unless the row's Unlock button or `/vir-unlock` was used; the `CHANGED` history is preserved. A sparse reply no longer aborts, the stored fields fill the gaps.
- **Row actions**: Recall (N turns), Unlock identity, ↻ re-render from stored fields (no AI), and Delete (card + pin + recall records, with confirmation), next to Pin and the AI 🔄.
- **Diagnostics**: one expandable row per card with its real token count (ST tokenizer, cached) and the exact card text that is injected; no 12-row cap; tier wording now says which cards are constant and which are keyword-gated.

### Cleanup

- Removed dead code (`toastInfo`, `lockedVisualCard`, `activeNamesFrom`, the retired `FF4_VIR_STATE` slot and its depth) and fixed the legacy contract toggle's tooltip and `/vir-status` line.
- Public API for diagnostics and the harness: `window.ff4VirApi` (settings, reapplyTiers, syncRecoveryEntry, rowAction, rerenderForTemplate, refreshViaAI, diagnostics, generation hooks).

## 6.4.0 (2026-10-21)

### Image profiles (Anima / Krea2)

- New **Image profile** setting in the panel: `Krea2` (default) or `Anima`. It is manual and never follows the chat-completion preset name; the old `/anima/i` sniff on the preset name is gone.
- **Krea2** renders the full `PIC_LOOK` row only. **Anima** adds the `PIC_LOOK_SHORT` row (short identity line for the Qwen3-0.6B encoder) and a new `PIC_TAG` row: a booru-style canon tag built from `full_name` + `source` (`margaret nearl (arknights)`); original characters get no tag.
- A model-supplied booru tag (`canon_tag` in the VIR packet, or a `PIC_TAG` row that differs from the mechanical form) is kept as a `CANON_TAG` identity row under both profiles, so it survives a Krea2 render and never goes stale after a `SOURCE_NEEDED` fill-in.
- Switching the profile re-renders the current chat's Detailed cards from their stored fields (no AI call, same parse/render round trip every packet uses). Other VIR worlds self-heal when their chat is opened. A card that the two extra rows push over the 900-token cap is still re-rendered and named in a console warning.
- The status panel now shows **Injecting now**: what the extension is putting into the prompt, counted with SillyTavern's tokenizer, broken down into constant cards, keyword-gated cards (listed, not counted), scene, rules, recovery and the optional contract. A hint under the profile select names the active preset and warns when it, or the Image Auto Generation profile, disagrees.
- Public API: `window.ff4VirGetProfile()`, `window.ff4VirRerenderProfile()`, `window.ff4VirUpdateStatus()`; `window.ff4VirGetPicCopies()` records gain `tag` and `profile`.

### Card rendering and identity work since 6.3.0 (previously unreleased)

- Ready-to-copy picture rows at the top of every Detailed card: `PIC_LOOK`, `PIC_WEAR`, `PIC_BARE`, `PIC_SCALE`, `PIC_IDENTITY`, in a fixed encoder-friendly order (skin, hair, eyes, face first; body second), with one fragment per body region and nipple/genital words held back for `PIC_BARE`.
- Canon identity: `full_name` + `source` lead every identity row ("Nezuko Kamado from Demon Slayer"); `SOURCE_NEEDED`, `LOOK_NEEDED` and `VOICE_NEEDED` fill-in rows ask the model for missing fields in copyable JSON.
- Identity locks: `gender`, `ethnicity`, `age_visible`, `size_class`, `height_visual`, `body_material` rows; stored identity words change only with a declared `identity_change` or `/vir-unlock`; placeholder segments ("unknown", template words) are dropped.
- Identity hygiene: state, mood and lip-paint words are scrubbed from identity rows at store and render time (lip colour moves to makeup); cup letters become size words at render time; numeric heights never reach a prompt.
- Wear rows: coverage state pinned on every covering garment, `worn` dropped, wet words removed next to clothes, hidden underwear omitted, bare-region lists kept out of `PIC_WEAR`, held props left to the beat, a dry camisole layer under light tops on women.
- Person rows: `VOICE`, `MOOD`, `PACE`, `STEP` (relationship stage ladder) and `BOND <name>` rows; the player card gets a `PIC_ROLE` row and no person rows.
- Parser: `robustJsonParse` repairs unmatched closers; nested object fields are flattened; legacy `[PIC COPY]` entries are normalised; `PIC_IDENTITY` round-trips `full_name` and `source`.
- Budget: Detailed cards trim live-state rows instead of falling back to Standard (which lost identity fields).

## 6.3.0

- Require the source/show-name field; pose field is self-only.
