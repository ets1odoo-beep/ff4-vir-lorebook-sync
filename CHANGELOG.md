# Changelog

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
