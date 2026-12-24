# Changelog

## 6.22.0 (2026-12-24)
- **Short name for original characters in pictures** (new checkbox, on): the identity line of an original character starts with the short name ("Lissy is an adult woman ...") instead of the full name. In "The Last Glass" the wife was stored as "Lissy Varkey" and her husband as "Varkey", so every picture prompt held "Lissy Varkey is ...", "Varkey Chacko is ..." and "Varkey wears ...", and pictures with all three put the husband's looks on the player. Characters from a real show, game or book keep "Full name from Show". Off = the full name, as before.

## 6.21.0 (2026-12-24)
- **Slim cards** (new checkbox "Send look and clothes once", on): at prompt time a character card drops every row whose words already stand in that person's two `[PIC_BLOCK]` lines (PIC_LOOK, the identity field rows, OUTFIT and ACCESSORY rows), the TALK row when the roster's TALK NOW line covers the person, and the picture block's USE, SIZE and player lines use a shorter wording. A row with any word that is not in the picture block stays. Lorebook files, stored rows and the HUD are unchanged.
- **Cache-friendly depth** (new checkbox, on): at prompt time cards and scene go out at depth 1 instead of 2, ordered in front of the picture block. With Semi-strict post-processing a depth-2 block is glued onto an older message and changes it every turn, which cost one extra exchange of prefix cache.
- Measured cause: deeprelay / DeepSeek 4.1 flash chats sent about 3.5k uncached VIR tokens a turn with each person's look words three times.
- **Short identity line for Krea2 / MOSS** (new checkbox, off): the picture block can give the short line the Anima profile uses. MOSS test, 3 shots, full against short at the same seed: the same people in every pair. Off by default because switching it in a running chat can change the fringe once.

## 6.20.0 (2026-12-24)
Identity line without filler, clearer height rule. In the "Chained Catgirl" chats the first picture's person differed from every later one, and four prompts put a kneeling woman's head "level with his chest".
- **Identity line:** fragments that only say a human part is human ("a human face", "human hands with short nails", "human-sized"), "bare feet" and a height against a named person ("a head shorter than Etwin") no longer enter the line, on both profiles. A weak model fills `non_human`, `hands_feet` and `size_class` with them, so the stored line differed from the sentence the model wrote in its first picture. Claws, paws and "a head taller than a human" stay. The stored rows are unchanged.
- **SIZE line:** the height anchor is now spelled out (a head shorter = level with the chin) and is allowed only when both people stand; kneeling, sitting, lying, bent over, hanging or carried people get no anchor.
- Preset side (`tools/lean-preset/build.py`): tall frame for two people stacked upright, one posture per person, clothes opened in a picture are sent as outfit and exposure.

## 6.19.0 (2026-12-24)
Cup letters follow the image profile. Until now every cup letter was deleted from the identity line on both profiles (an October rule from the first Krea2 model). A render test on the MOSS model showed that a cup letter beside its size word holds or strengthens the size, while a cup letter alone still draws too small.
- **Krea2 profile:** the cup letter stays ("gigantic teardrop H-cup breasts"); a cup without a size word gets one in front ("H-cup breasts" becomes "gigantic H-cup breasts").
- **Anima profile:** the cup letter is swapped for the size word, as before.
- **Size words** are now the Lean presets' ladder: A-B small, C medium, D large, E-G huge, H and above gigantic ("very large and heavy" is no longer produced).
- Preset side: `tools/lean-preset/build.py`.

## 6.18.0 (2026-12-10)
Talking style by card type, strong. After 6.17.0 the lines still read like a book: a college girl, a childish sister and a mother of forty spoke the same clean English, and the stored voice sample was itself clean print. Wanted: "Haaah?! Nah nah nah, that's SO not fair!!", "Ara ara~ r-running away from my cooking?", "Stop... just STOP! I-I'm married, okay?!".
- **Voice row = four labelled parts:** `type:` (the kind of talker the card's personality words make them, played up), `words:` (sound words, slang, their name for the player), `marks:` (how the lines look on the page: stretched words, ~, !!, ?!, stutter, CAPS, trailing ...), `sample:` two lines in that style, one happy and one upset. A stored voice without that style shows `VOICE_NEEDED` and the identity lock lets that one rewrite through.
- **`TALK:` row** under each NPC's VOICE row: that person's own marks and words as an order for this reply.
- **`TALK NOW` lines in the roster block, and the roster block moved to depth 0** (after the newest message and the preset's last check): the story's TONE and the sample lines of the NPCs on scene are the last thing read before the reply. Deep in a long chat the model otherwise copies its own earlier replies.
- Voice length in trim mode 320 to 400 characters. Preset side: `tools/v6-presets/fix_style_20261210.py`.

## 6.17.0 (2026-12-10)
Livelier roleplay. In the Nicole chat of 2026-12-09 (DeepSeek v4.1 flash) the replies were flat: no visible feeling, dialogue like print, and the character could not admit anything. Three tracker rows were part of the cause.
- **STEP paces touch only.** Every STEP row now ends with "STEP paces touch and sex only: anger, tears, fear, joy and hard truths are never stopped." Before, "a private admission or more is stopped in this reply" was read as a ban on feelings.
- **`TONE:` row.** The story's feel, sent once as `scene.tone` (from the card's genre and first message), is kept in the scene entry through every room and day and shown as its first row. It is for narration and spoken lines, never for a picture. A scene without it shows a `TONE_NEEDED` fill-in (hidden from the story request in two-request mode).
- **Voice with a sample line.** The voice fill-in asks for four parts: register, tell (pet words, slang, swearing), break (how the speech changes under stress) and `sample: '...'`, one spoken line from the card. A stored voice without a sample shows `VOICE_NEEDED` once and the identity lock lets that one rewrite through. Voice length in trim mode 240 to 320 characters.
- Backup: `index.js.bak-6160-20261210`. Preset side: `tools/v6-presets/fix_lively_20261210.py`.

## 6.16.0 (2026-12-03)
Story clock: time jumps. In three chats of 2026-12-03 (two models) a message like "*no reply for a week*" moved only the date in the header; the room, the clothes and, in two of them, the very minute stayed for up to a month of story time. Nothing in the extension knew a date, the picture block handed the old clock back as NOW, and the feedback lines pushed the old clothes back.
- **Story date.** The date of the reply header is stored with the scene (`DATE:` row; `scene.date` from the packet when it sends one) and shown in `NOW:`. The hour is taken from the header when the packet sends none. Chats without a dated header behave as before.
- **`[TIME_JUMP]` line before the reply.** When your newest message says time passed ("2 days passed", "next morning", "night passed", "no reply for a week"), the reply that answers it gets one line: new scene at its own hour and place, a night or more means that day's clothes, and what happened meanwhile (known things open the scene, unknown things go in Thoughts and a recall SECRET row). Not for Continue or quiet runs. Words in quotation marks do not count; "for a week" and "after 3 days" count only between asterisks, because in speech they look back.
- **`[DAY_DRIFT]` line after the reply.** When a new story day began (5 hours or more later, so 11:48 PM to 12:05 AM is the same night) and an NPC's clothes were stored before it, the block asks once whether they changed, for at most two replies. It ends when an outfit arrives. The player is left out.
- **Clothes of the new day from the pictures.** While that question is open, clothes that every picture of the reply agrees on are stored when the packet left outfit out. Not for the player, not when a picture shows the person without a wears sentence, not when nothing new is worn (the stored line pasted or shortened, a garment taken off).
- **No feedback against a change of clothes.** A person whose outfit arrived in the reply, or whose day question is open, is not measured against the wears line, and the two-reply reminder is dropped. Before, a correct change of clothes was answered with "shortened wears line, paste it word for word".
- **Old bare list goes with the old clothes.** An outfit that replaces garments clears `exposure` when the packet sends none or repeats the old one word for word.
- **Jump in the scene entry.** A packet dated 5 hours or more after the stored moment clears POSITION, STACK and AFTERMATH unless it sends them, and may describe the same room anew in fewer words.
- **Secrets are kept.** A recall row that starts with `SECRET` stays when a new recall list leaves it out (at most 6, oldest out) and goes when the list carries `REVEALED Name: ...`.
- **Block wording.** The USE line allows the new wears sentence for a person whose clothes change in the reply, and says NOW is the last reply's clock.
- Fixed: "from Etwin's eyes" was counted as naming the player in the picture and gave a false identity drift line.
- Fixed: two card re-render paths did not store the hidden card data, so hidden fields were lost on the next read.
- Setting: **Story clock** (on by default). Off: no `[TIME_JUMP]`, no `[DAY_DRIFT]`, no clothes taken from pictures; the date is still stored.
- Two-request mode: the story request gets `[TIME_JUMP]` after the scene; request 2 gets `[DAY_DRIFT]` for the reply's own date.
- Limits: the reply needs its bold header with a year and a VIR packet; an NPC who was away during the jump gets no line on return.
- Tests: `tools/profile-harness/run.mjs` (51 new checks); `tools/profile-harness/replay_storyclock.mjs` replays a real chat file offline and prints the lines that would have been sent.

## 6.15.0 (2026-11-27)
- Two-request mode: request 2 now also gets **EARLIER**, the story text just before the turn. Before, it saw only the card, the stored rows, your last message and the reply, so on the first turn (nothing stored, greeting not passed) it had to guess the place, the clothes and who is present.
  - Usually one exchange: the reply before, and your message before that (about 400 tokens).
  - While nothing is stored yet: the chat so far, newest kept, up to 8,000 characters. On the first turn that is the greeting.
  - Plain story text only: picture prompts, pictures, VIR packets, thoughts and options are left out; a long message keeps its end.
- Picture rules preset (Krea2 - V6 TwoPass PIC): the task names EARLIER, and guard rule 5 says what EARLIER states and the reply does not change is still there.
- Switch without a control: `twoPass.earlier: false` in the extension settings turns it off.

## 6.14.3 (2026-11-27)
- Two-request mode: **✕ cancel** at the right end of the status line while request 2 runs (also `/pic-pass cancel`). Request 2 is stopped and nothing of it is written: the reply keeps its picture positions, the VIR rows stay as they are, and a message that was waiting is sent at once. A cancelled reply is not run again by itself; the line and the placeholders offer it.
- The typed commands work again (`/pic-pass`, `/vir-mode`, `/vir-rewind`, `/vir-status` and the other `/vir…` commands). SillyTavern 1.19 no longer hands out its command parser the way the extension asked for it, so none of them was registered; typing one gave "Unknown command".

## 6.14.2 (2026-11-27)
- Two-request mode: a **Request 2 model** list under "Request 2 on another connection". It shows the models of the chosen connection (loaded from that provider, free ones first, ↻ loads it again), the model saved in the profile as the first entry, and "type a model id…". The choice is kept per connection profile; the profile itself is not changed.

## 6.14.1 (2026-11-27)
- Two-request mode: the "Request 2 model" list is now a checkbox, **Request 2 on another connection**, with the list of connection profiles next to it. Ticked: request 2 goes to that profile (its provider, model, key and address); the story request is not changed. Unticked: the same connection as the story.
- "Same connection" now really is the connection in use: the provider and model of the API panel as it stands. Before, it took the saved values of the selected connection profile, so a model changed by hand without saving the profile sent the story to one model and request 2 to another. The address fields also come from the live settings, not from the rules preset's own copy.
- A chosen profile that was deleted fails with a plain message instead of quietly using another model.

## 6.14.0 (2026-11-27)

Two-request mode rebuilt after the first real use ("buggy as hell", 2026-11-26). An independent code review listed the weak points; each was replayed in a separate SillyTavern instance (tools/twopass-lab, fake model, stub draws) and fixed.

Next message no longer gets stuck
- The wait for request 2 moved from GENERATION_STARTED to SillyTavern's generation interceptor (manifest `generate_interceptor`). A message sent while request 2 runs appears at once, the Stop button works, and the story request starts the moment request 2 is applied. Before, the send was held before the message was even shown, for up to 390 s, with no Stop.
- Stop during that wait ends only the waiting generation; request 2 keeps running. A chat switch during the wait cancels the waiting generation (it can no longer fire in the other chat).
- "Request 2 is planned" from the moment a reply ends, so nothing slips into the gap before it starts.
- A generation that left no reply of its own (failed story request, stopped while waiting) no longer touches the reply before it.

Answer reader (pic-pass.js)
- The VIR update is the LAST closed vir fence; the pictures are the tags after it. A draft before it is ignored.
- A tag may run over several lines or carry a prefix ("[PIC 1] -> ..."); with more tags than markers the last ones win.
- A marker without a picture is never deleted. It stays, shows a placeholder and is offered again (before: an answer with the update but no picture deleted all markers and reported success).
- One or three markers: the request says so in plain words.
- One time limit for the whole job; a replaced job cannot touch the new job's state; no 2 s pause unless the source is NanoGPT.

Life cycle
- One reconcile step after reply end, request 2 end, swipe, delete, Stop, Continue, chat opened and mode switch: nothing (complete), run request 2 again once (interrupted by a reload or a swipe, under 20 minutes old), or a clickable line.
- A run that FAILED with an answer (error, time limit, cut off) is never run again by itself; the line offers it.
- The "unfinished" mark is saved within a second, so a reload during request 2 is picked up when the chat is opened, also for a reply whose markers were added by code.
- A second run for the same reply (missing pictures, text added with Continue) applies its update on top; nothing is rewound.
- The answer is not placed while that reply's edit box is open; it is placed when the box closes.
- A branch gets its own lorebook before request 2 reads or writes anything (the update went into the parent's book).
- Group chat: request 2 gets the card of every enabled member.
- Continue: SillyTavern rebuilds the reply from its prompt copy, which turned the finished pictures into empty markers (both were written and drawn again). The reply's own pictures are put back; only a new marker gets a picture. Without a new marker the line offers a VIR update for the added text.
- Stop on a story reply: no request 2; the line offers it for the text that is there.
- An unanswered player message after the reply no longer hides that reply from retry and resume.

Speed
- New setting "thinking" next to "Request 2 model": as the preset / low / off. Sent with request 2 only; no preset file and no story request changes. The hint row shows the last run's seconds and thinking tokens.
- VIR cards sent to request 2 drop the rows the picture block already carries word for word.

What you see
- A placeholder at each picture position (display hook, the stored reply is never touched): prompt not written yet / being written / being drawn / failed (click to retry) / pictures off for this chat (click to switch on and draw). Needs image extension 1.25.0 for the last three.
- The story preset no longer carries the "[ picture ]" display regex.

Per-reply backup
- After several messages were deleted at once, "applied up to" could point past the end of the chat, and a reply written at that index got no backup. Clamped.

Story preset (Krea2 - V6 TwoPass RP): guard rule 6 with the real BAD -> GOOD pair for "no new player message" (the model answered its rules). Protected slots and the 8 existing preset files unchanged (hash check in build_twopass.py).

Harness: 411 checks. Page matrix: tools/twopass-lab (fake-model/index.js).

## 6.13.2 (2026-11-26)

User report: "first turn goes, 2nd turn for pic not triggered". Request 2 had started (pending mark on the reply) and never finished; a reproduction on a copy of that chat took 165 s with 4,129 reasoning tokens (12.2k in, 5.4k out), against limits of 240 s and 6,000 tokens. A page reload during that time kills the request, and nothing picked the reply up again.

- A reply whose request 2 never finished is picked up when the chat opens: run again once when it is less than 20 minutes old, otherwise offered in the status line (click to write the pictures).
- A request that hits the time limit is not sent a second time (it only doubled the wait); quick failures still get one retry.
- Request 2 limits: 360 s (was 240 s), 8,000 answer tokens (was 6,000; reasoning is counted in them), a waiting send gives up after 390 s.

## 6.13.1 (2026-11-26)

User report after the first real use: "why it feels buggy?" (Ikko chat: 111 s of request 2 with nothing on screen, an empty send queued behind it, the model then answered its rules, and request 2 ran again for that answer).

- A status line above the message box while request 2 runs: what it is doing, seconds so far, how long it took last time; says so when a sent message is waiting for it. Done, failed and skipped results show there too; failed and skipped are clickable to run request 2 again.
- An empty send is refused while request 2 runs (the line flashes).
- A reply without a scene header (first line with two or more "|") gets no request 2; the line says so and offers to run it anyway.

## 6.13.0 (2026-11-26)

Two-request mode ("story first, pictures second"), switchable. User request: fit a 32k context by taking the picture and packet rules out of the story request.

- **Reply mode** dropdown (also `/vir-mode one|two`). "One request" is the behaviour of 6.12, unchanged. "Two requests": the story preset has no pic law and no VIR schema (about 3.7k tokens of rules instead of 10k); the reply holds prose and bare `<pic>` markers; a second request gets the picture rules, the card, the stored rows and that reply, and answers with the VIR packet and one `<pic prompt>` per marker.
- The mode is the source of truth for the preset: it selects the paired preset ("Krea2 - V6 Compact KREA2 PIC VIR" <-> "Krea2 - V6 TwoPass RP"; rules preset "Krea2 - V6 TwoPass PIC"), and puts it back when a connection profile loads the other one. A preset without a pair, and a [TOOL MODE] card, always run as one request.
- Request 2 (`pic-pass.js`): non-streaming, type `quiet`, samplers of the rules preset, connection of the profile in use (or one picked under "Request 2 model"); one at a time, 2 s after the previous request, 240 s timeout, one retry. Its packet goes through the normal packet path (`processMessageData(id, textOverride)`), so the 6.12 backup, swipe-back replay and `/vir-rewind` work. Its tags are placed word for word at the markers; a marker without a tag is removed. A reply without markers gets one after its first and one after its last story paragraph.
- A new swipe, regenerate, delete, chat change or Stop drops a running request 2. A normal send waits for it (in GENERATION_STARTED) so the next reply is written from current rows.
- At prompt time only, the story request gets no [PIC_BLOCK], Recovery or Rules entry and no PIC_ROLE/PIC_WEAR/PIC_BARE/*_NEEDED/LAST_SHOT rows. Lorebook files keep every row.
- Failure or an answer cut off by the token limit: the reply and the state stay as they are; "Pictures for last reply" or `/pic-pass` runs request 2 again.
- New events/globals: `ff4-vir:pics-placed` (the image extension draws on it), `window.ff4VirTwoPassActive()`.
- Not built: Anima and Chat pairs; group chats send only the current character's card to request 2.
- Harness: 390 checks after 6.13.2.


## 6.12.0 (2026-11-21)

Traced in the Neha "Truth or Dare" chat: eight swipes of one message were all applied on top of each other, a naked man was dressed again from an old picture sentence, and a branch shared its parent's book.

- **Per-reply backup.** Before a reply's packet is applied, the state of every person, the scene, recall and pins is stored with the chat (`chat_metadata.ff4VirHistory`; newest 20 replies, 120 KB, unchanged people share one copy). The reply's packet is kept on the message (`extra.packets`), so each swipe keeps its own.
- **New swipe / Regenerate:** the old reply's changes are taken back before the prompt is built, so the new reply is written from, and applied on, the state before that message. A person only the rejected reply invented is removed.
- **Swipe back or forward:** the stored rows follow the swipe on screen. **Deleting** replies takes their changes back. A stopped or failed swipe puts the shown swipe's state back. Quiet generations and Continue never restore anything.
- **Manual:** `/vir-rewind` (newest backed-up reply), `/vir-rewind 42` (message 42; later replies are applied again), `/vir-rewind 42 stop`; button "Undo last reply's VIR changes" in the settings panel; status row "Reply backups".
- **Branches:** on its first reply a branch gets its own copy of the book, set to the branch point; a book that belongs to another chat is no longer re-mapped to the branch.
- **Nudity is stored.** An outfit sent as `nothing`, `nude` or `naked` is stored as `completely nude` on create and on update (it used to count as "no value": the old outfit stayed, or the person had no outfit at all). Furred and scaled creatures keep an empty outfit.
- **Picture fill narrowed** (`fillOutfitFromPics`): only a person created by this reply without an outfit is dressed from a picture sentence, and never with a garment that PROPS or the person's removed list holds.
- One write lock around every VIR book change (generation end, swipe, delete, rewind).
- Replies written before 6.12 have no backup; for them the behaviour is as before.
- Harness: 344 checks (31 new).


## 6.11.1 (2026-11-11)
- A stored `condition` goes into a person's pasted picture line only when it describes that person's own body. A fragment about someone else ("drool running down his shaft", stored on the woman) was pasted into her nude line in every picture.
- The SIZE line asks for the head-height anchor only while both people stand upright; lying or stacked bodies get none (the anchor was being written into a sixty-nine picture).

## 6.11.0 (2026-11-11)

Faults traced in the saved V6 test replies; each one was a gap here, not in the preset.

- **Looped name list repaired** (`robustJsonParse` pass 5, `repairNameList`): in a five-person first reply the model wrote `"active":"Etwin,Aria,Hana Suzuki,Hana Suzuki,…` 51 times and the list never closed, so the whole packet, five complete people included, was dropped. The names are deduped, the broken last fragment is cut and the next key gets its quote back.
- **People kept when the rest is unreadable** (pass 6, `salvageArrayObjects`): every complete object of `characters` (and `states`) is stored; the scene stays as it was and the status line says so.
- **Unreadable packets are kept** in `message.extra['ff4-vir-lorebook-sync'].failedRaw` (they used to be stripped from the message and lost).
- **Outfit taken from the picture** (`fillOutfitFromPics`): a person stored without clothes (a create packet with no `outfit`) gets the reply's own "{Name} wears …" picture sentence as outfit, minus the coverage words this extension adds. Before, nothing was stored and the next reply invented new clothes (pink bikini, then black, then "bare from the waist down"). A later packet that sends `outfit` replaces it.
- **"bush" no longer in a clothed identity line**: `bush`, `pubes`, `landing strip`, `mound`, `happy trail` now count as region words, so they appear only in the bare line of an exposed person ("full dark bush" was pasted into every picture of fully dressed people).
- **Memory scene entries are never a person's card** (`findCharacterEntry`): the local source-backed memory writes its "[STMB] Source-backed scene" entries into the same chat book with story words and names as keys; those entries are skipped (the source of the lowercase keywords fixed around in 6.10.0). An entry an older version already adopted stays that person's card.
- **Clearer drift lines**: a person named by place only gets "named X without X's two lines"; a shortened wears line lists the missing words ("opaque", "covering her chest").
- **Wears reminder held for two replies**: GLM 5.1 pasted the wears lines in full only in the reply right after a drift line and shortened them again one reply later (56% -> 100% -> 56%). After a wears drift, the two next clean replies keep one reminder line.
- **Anima, four or more people in the block**: one `MANY:` line says each picture shows the one or two people its beat is about (three full Anima blocks were still about 2,100 characters on GLM 5.1; its limit is 1,800). Krea2 is unchanged.
- `ff4VirApi` exposes `parsePacket`, `repairNameList`, `outfitFromPicSentence`, `fillOutfitFromPics` for the harness.

## 6.10.0 (2026-11-11)

Fewer repeated words per turn, and no stale feedback.

- **New people no longer merged into another card** (`findCharacterEntry`): a card key counts as that person's name only in the packet's own spelling. Lowercase search keywords that another tool had put on a card ("emi", "yuki" on Hana's card) made two new characters update Hana's card, so they never got cards or picture lines and Hana received their clothes (found in the V6 live test with five people).
- **No camisole under swimwear**: a light bikini top, swimsuit or bra no longer gets the "completely dry, a white camisole underneath" words in its wears line (found in the V6 live test: "small white string bikini top ..., a white camisole underneath").
- **Stale drift fixed** (`notePicDriftForMessage`): after a reply with no picture the previous reply's `[PIC_DRIFT]` lines stayed in the pic block. Now they are cleared when a reply has no picture (the streak is kept).
- **Send outfit and room once** (new setting `stateOnce`, on by default, checkbox beside the picture block one): the pic block already carries each person's wears line and the room words, so at prompt time (`WORLDINFO_ENTRIES_LOADED`) the card copies of the people the block names lose their `PIC_WEAR`/`PIC_BARE` rows, and the scene copy loses `SETTING`/`PROPS`/`LIGHT` (its USE line says they are in the [PIC_BLOCK]). Only when the pic block is on and holds a wears line for that person (the "not itemised/stored" fallback keeps all rows).
- Lorebook files and stored rows are not changed: entries in the loaded lists are replaced by copies. `OUTFIT`, `UNDERWEAR` and `ACCESSORY` rows stay, because hidden underwear and the raw garment names live only there. Same result before or after the memory cache split.
- `VERSION` constant corrected (said 6.9.0).

## 6.9.1 (2026-11-09)

Live state: an object is either on a person or in the room, never both. In the Reina chat the bags were put down and listed in `PROPS`, but the stored accessories kept "backpack on his shoulders" / "school bag on her shoulder", and the pasted wears lines put them back on in 5 of 11 replies; the school uniform's bowtie stayed on a new slip dress.

- **People vs room, after every packet and on every pic-block rebuild** (`reconcileCarriedProps`): a garment, shoe, bag or accessory that `PROPS` holds leaves that person's outfit/accessories/equipment and goes to `removed` with its place; a piece written with a furniture place ("handbag on comforter beside her") is set down, moved to `removed` and added to `PROPS`. The room always wins (the model echoes stored rows long after a bag is put down); a pick-up drops the object from props. The last garment is never stripped by inference (an empty outfit draws nude); several people with the same object: only the one the prop names. Old chats are fixed on the next chat open.
- **Merge**: a stored place in an accessory's identity ("handbag on her shoulder") is cut before the new place is added, so the row no longer reads "on her shoulder, on comforter beside her" or "on his shoulders, on his shoulders". Layer words ("coat over a white dress shirt") are kept.
- **Outfit swap**: an update that drops outfit pieces also drops a sticky accessory whose words sit inside a dropped garment (the shirt's "red bowtie"). `"accessories":"none"` (or `""`) now empties the list; before, an empty value kept every old piece.
- `removed` keeps one entry per object (latest place wins, at most 8).
- Harness: 14 checks from the Reina chat's rows (255 total).

## 6.9.0 (2026-11-05)

Picture consistency, by assisting the model (nothing here rewrites the model's picture prompts).

- **`[PIC_BLOCK]` lorebook entry at depth 1** (constant, no recursion; setting "Ready-to-copy picture block"): for everyone on scene and the player, the identity sentence and the wears sentence in their final form (Krea2: the full `PIC_LOOK` row; Anima: the short row plus a `tag:` line), the `SCENE`/`PROPS`/`LIGHT` words from the scene entry, and a USE line. The model pasted a stored row word for word only part of the time (GLM 5.2: identity 67%, wears 41% of pictures) because the rows sat in template form further up; a ready sentence just before the reply is the easiest thing to copy. Rebuilt on every packet, on chat open, on tier changes and on profile changes; counted in "Injecting now".
- **Drift feedback**: after each real reply the picture prompts are compared with the stored rows (share of each row's words found, the same measure as `tools/kimi-presets/audit_kimi.py`; the worst picture per person; a missing or pronoun-subject wears sentence). When a row was reworded, the next turn's `[PIC_BLOCK]` carries up to three `[PIC_DRIFT]` lines quoting the model's own sentence and saying what to paste instead; a clean reply clears them. The summary is stored on the message (`extra['ff4-vir-lorebook-sync'].drift`) and shown in the panel ("Row drift last reply").
- **Event `ff4-vir:parsed`** (`{ messageId, swipeId, packets, eligible, drift, at }`, also `window.ff4VirLastParsed`) at the end of every GENERATION_ENDED pass; Image Auto Generation 1.22.0 waits for it before drawing.
- Row fixes: the short row (Anima) always keeps the breast size among its four body words and no longer repeats the age word; the wears row keeps its "opaque" / "completely dry, a white camisole underneath" words for light tops (they were dropped during development and put back after a white shirt drew sheer in the live test: with the pic block the line is pasted whole, so the words reach the picture); swimwear, leotards, bodysuits and lingerie count as clothing (a one-piece swimsuit opened the row with "completely nude"). A dress whose exposure says the chest is bare (a low neckline) still gets "covering her hips and butt": without it the rear view was drawn bare below the apron. "upper chest" in an exposure row (a low neckline) no longer counts as a bare chest: it stripped the chest coverage words from a dress line and Anima drew the breasts out.
- Persona seeder: fill-only (the persona text never overwrites species, hair, outfit or any field the AI already wrote for the player); gender comes from an explicit word, not a pronoun.
- `identity_change` can name fields: `{"hair": "cut short by the barber"}`, `["hair"]` or `"hair: reason; eyes: reason"` unlock only those fields; a plain string or `true` still unlocks all of them.
- Lossless storage: the stored fields ride each card entry as JSON (`entry.ff4vir`, tied to the rendered text by a hash), so the Detailed token cap's trim no longer loses fields on the next parse; a card edited by hand falls back to the parsed text.
- With streaming on, a quiet generation started by another extension (memory, summaries) while the packet was being parsed used to reset the real-turn flag, so the reply counted as quiet: no miss tracking, no recall decay (and no drift measurement). The flag is now read before the first await.
- The image profile also follows the preset name seen at every generation start: the PRESET_CHANGED event was not delivered after a `/preset` slash command.
- Fantasy races, monsters, anthro and origin in the rows: the full row puts the non-human markers, body material and size class right after the origin words (they were the last words of a long row); the Anima short row keeps the species word, up to three markers, the size word and paw/claw hands (it started at the age phrase, so an elf lost her ears); fur, scales and marker fragments no longer claim a body region (an anthro's "orange fur with a white chest" dropped her breasts). Under the Anima profile the pic block adds a `{Name} tags:` line of booru species and skin tags (elf/pointy ears, dark elf, orc/tusks, demon girl/horns/tail/wings, furry/snout/body fur, dark skin/dark-skinned female, tan, colored skin...) built from species, non_human and skin; API `speciesTags`.
- The pic block's wears line carries the stored bare words where a region is bare (`{Name} is completely nude, bare breasts, bare belly, small pale pink areolae, trimmed dark pubic hair`; topless with a skirt: the garment then the chest words). Areola and pubic-hair types never reached a picture before (13 mentions in 558 Krea2 prompts) because only the model could add them.
- The player's note in the pic block now says every picture that names or shows the player carries both lines (only a first-person view leaves them out); the old "for third-person shots" wording let the model skip the player's block, and Krea2 then drew a second copy of the other woman.
- The pic block carries a `SIZE:` line when a stored `height_visual` compares two people who are both in the block ("Aomi is a head shorter than Etwin."; one per pair, numeric and "average" heights left out), with how to write it (size words in the shot sentence, a body-part anchor in the placement). The relative height never reached a picture before, so a 1.82 m woman and a short man were drawn the same size. API `buildPicBlockSizeLine`.
- The pic block carries a `NOW:` line (scene time, day part dawn/morning/midday/afternoon/evening/night, and the weather word of the latest reply header) and, when the stored LIGHT belongs to another part of the day (daylight or overcast words at night, moonlight in the morning), a `[LIGHT_DRIFT]` line asking for the hour's light and a new `scene.light`. LIGHT is saved once per room and was copied all evening (a 4:52 PM "overcast light from a window" in every picture until 8:44 PM). The USE line now says the light sentence fits NOW. API `buildPicBlockNowLines`, `dayPart`.
- `ff4VirGetPicCopies` adds `wear`, `bare`, `nude`, `gender`, `block`; `ff4VirGetScene` adds `props`, `light`, `shot`; API: `events`, `entryVir`, `measurePicDrift`, `buildPicBlockLines`, `buildPicBlockContent`, `rebuildPicBlockEntry`, `describePicDrift`, `seedUserPersonaVir`, `personaToVir`.

## 6.8.0 (2026-11-05)

- The image profile follows the chat-completion preset's name (same rule as Image Auto Generation 1.21.0): "Anima" in the preset name selects Anima, "Krea" selects Krea2, on every preset change and once at boot; the current chat's cards are re-rendered for the new profile (`PIC_LOOK_SHORT` + `PIC_TAG` rows appear or go). The dropdown stays a manual override until the next preset change.

## 6.7.0 (2026-11-01)

Row-builder fixes from the Anima picture reviews (Inami, Aoi, Rowena, Luthecia chats). Existing Detailed cards re-render on their next chat open.

- `hairPhrase`: the hair noun now lands in the head of the phrase. A hair field stored as loose words ("dark brown, short, slightly wavy, bare forehead with hair pushed back") used to keep its noun only in the fringe fragment, so "short" fell to the bare-adjective filter and "dark brown" was dropped as a duplicate of the eye colour; the row reached the picture with no hair colour and the man was drawn blonde in eight pictures. Hair fragments are never subset-dropped any more.
- `vagina` added to the genital regexes: stored as anatomy it passed the silhouette filter and sat in every clothed PIC_LOOK (a crotch slit drawn through shorts).
- `canines`/`incisors`/`molars` filtered from the lips phrase ("full sharp canines lips").
- PIC_WEAR opens with "completely nude, bare breasts, bare belly" (men: bare chest) when nothing in the outfit covers the body and a region is bare, instead of listing a ribbon or boots as the outfit ("wears a white ribbon" was drawn as a white top on a nude woman). A piece whose location was appended twice ("in her hair, in her hair") is collapsed.
- API: `buildPicLookLine`, `buildPicLookShortLine`, `buildPicWearLine`, `buildPicBareLine` on `window.ff4VirApi`.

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
