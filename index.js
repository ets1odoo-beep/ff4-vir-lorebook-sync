// FF4 VIR Lorebook Sync — v6.4.0 (image profiles: Anima / Krea2 card rows)
// v6.4 changes:
//   - Manual "Image profile" setting (anima | krea2). Anima renders the
//     PIC_LOOK_SHORT and PIC_TAG rows the Anima preset copies; Krea2 renders
//     neither. Switching re-renders the current chat's Detailed cards from
//     their stored fields (no AI call); other worlds self-heal on open.
//   - Status panel shows what VIR is injecting now, counted with ST's tokenizer.
// v6 changes:
//   - SillyTavern owns ALL injection. The extension only writes lorebook entries
//     with tier flags (constant/order/depth/key[]); ST decides what gets injected
//     based on its native keyword-gating engine.
//   - Three templates with strict per-character token caps: Compact (≤128 tok),
//     Standard (≤192 tok), Detailed (≤256 tok). Renderers enforce the budget.
//   - Per-character Refresh button (one-off AI generation to re-emit in current
//     template) replaces per-character template override (which confused the AI).
//   - Recall decay now persists every turn (was only saved on expiry).
//   - Listeners are idempotent across re-init.
//   - Sparse-entry detection lets delta updates backfill corrupted bases.
//   - worldInfo load failures surface to the user instead of silently
//     overwriting with empty data.
// AI emits ```vir code-fence blocks; extension parses, updates lorebook entries
// dynamically (smart tier system), strips JSON from visible chat.

import { extension_settings, getContext, saveMetadataDebounced } from '../../../extensions.js';
import {
    chat_metadata,
    eventSource,
    event_types,
    getCurrentChatId,
    getPastCharacterChats,
    getRequestHeaders,
    name1,
    saveMetadata,
    saveSettingsDebounced,
    syncMesToSwipe,
} from '../../../../script.js';
import { power_user } from '../../../power-user.js';
import { Popup, POPUP_RESULT } from '../../../popup.js';
import { getTokenCountAsync } from '../../../tokenizers.js';
import {
    METADATA_KEY as WI_METADATA_KEY,
    getWorldInfoSettings,
    deleteWorldInfo,
    loadWorldInfo,
    saveWorldInfo,
    selected_world_info,
    updateWorldInfoList,
    updateWorldInfoSettings,
    world_names,
} from '../../../world-info.js';
import { createPicPass, countMarkers, hasFullPicTag, placeTags, parseAnswer, earlierFor, earlierText, PIC_MARKER_RE } from './pic-pass.js';

// ============================================================================
// CONSTANTS
// ============================================================================
const EXT = 'ff4-vir-lorebook-sync';
const VERSION = '6.21.0';
const WORLD_PREFIX = 'FF4 VIR - ';
const CHAT_OVERRIDE_KEY = 'ff4VirOverrides';

// Tier system — re-applied every sync based on scene_state
// Tier A: pinned mains (always inject)
// Tier B: chars in scene_state.active_characters (constant=true)
// Tier C: chars in recall window (constant=true for N turns)
// Tier D: offscreen chars (constant=false, keyword-only — costs zero tokens until mentioned)
const TIER = {
    PINNED:    { order: 60, depth: 1 },
    ACTIVE:    { order: 70, depth: 2 },
    RECALL:    { order: 72, depth: 2 },
    OFFSCREEN: { order: 80, depth: 3 },
};

// Dialogue color palette — light/bright colors only (dark-theme readable)
// Stored inside each char's voice_lock.dialogue_color so AI sees it in VIR
// context and references it consistently.
const DIALOGUE_PALETTE = [
    '#FF8A80', // coral red
    '#FFAB91', // peach
    '#FFCC80', // light orange
    '#FFE082', // butter yellow
    '#FFF59D', // pale yellow
    '#A5D6A7', // mint green
    '#80CBC4', // soft teal
    '#80DEEA', // light cyan
    '#81D4FA', // sky blue
    '#90CAF9', // ice blue
    '#B39DDB', // soft lavender
    '#CE93D8', // light orchid
    '#F48FB1', // rose pink
    '#F8BBD0', // pale pink
    '#E1BEE7', // pale violet
    '#FFD180', // honey
];

// Regex patterns for packet detection
const SYNC_RE_FENCE = /```vir\b\s*\n?([\s\S]*?)\n?```/gi;
const SYNC_RE_XML = /<vir_sync\b[^>]*>([\s\S]*?)<\/vir_sync>/gi;
const TAIL_SCAN_CHARS = 5000;

// ============================================================================
// DEFAULT SETTINGS
// ============================================================================
const defaultSettings = {
    enabled: true,
    replyMode: 'one',                // 6.13.0: 'one' = reply carries story + pictures + packet; 'two' = story first, request 2 writes packet + pictures
    debug: false,
    autoHideSyncedPackets: true,
    bindToChat: true,
    cleanupOnChatDelete: true,
    smartTiers: true,                // recommended: dynamic constant flag per scene
    contractInjection: false,        // DEPRECATED legacy path. The v6 design carries the
                                     // contract via the constant "FF4 VIR Rules" lorebook
                                     // entry. Leaving this on duplicates the full ~3k-token
                                     // contract (setExtensionPrompt copy + lorebook copy) at
                                     // the same depth every turn. Keep false.
    // The "FF4 VIR Rules" lorebook entry carries this extension's own contract,
    // constant=true, in every chat. A preset that already ships a VIR schema
    // (the Krea2 preset does) then sends the model two contracts that disagree
    // on when to emit a character, on STATS UPDATE, and on field length. Off by
    // default: turn it on only for a preset with no VIR schema of its own.
    rulesEntry: false,
    seedUserPersona: true,           // auto-seed a pinned VIR entry from the active persona
    // 6.9.0: a ready-to-copy [PIC_BLOCK] lorebook entry at depth 1: the final identity and wears sentences of
    // everyone on scene, the SCENE/LIGHT words, and feedback when the last reply's pictures strayed from the rows.
    // The extension never rewrites the model's prompt; it hands the model the exact lines to paste.
    picBlockInjection: true,
    // 6.10.0: the prompt carries outfit (PIC_WEAR/PIC_BARE) and room (SETTING/PROPS/LIGHT) once, in the [PIC_BLOCK].
    stateOnce: true,
    // 6.21.0: prompt-time only. slimCards: a card row whose words already stand in that person's [PIC_BLOCK] lines is
    // not sent a second and third time. cacheDepth: cards and scene go out at depth 1 instead of 2, so the provider's
    // prefix cache keeps one more exchange (Semi-strict glues a depth-2 block onto an older message and changes it).
    slimCards: true,
    cacheDepth: true,
    shortLookKrea: false,
    // 6.22.0: an original character's picture lines start with the short name ("Lissy is ..."), never the full one
    // ("Lissy Varkey is ..." beside her husband "Varkey" made the image model mix the two people up).
    shortNameOriginals: true,
    // 6.16.0: time jumps. On: a [TIME_JUMP] line when the player's newest message says time passed, a [DAY_DRIFT]
    // line while clothes are from an earlier story day, and new-day clothes taken over from the pictures. Off: none
    // of the three (the story date is still stored).
    storyClock: true,
    picDrift: null,                // { world, messageId, streak, lines, summary } for the current chat only
    recallTurnsDefault: 8,           // longer than v4 for better long-term memory
    templateMode: 'Detailed',
    // Image profile: which picture model the preset in use writes for. Manual.
    //   krea2 - full PIC_LOOK rows only (Qwen3-4B encoder reads full English)
    //   anima - adds PIC_LOOK_SHORT + PIC_TAG rows (Qwen3-0.6B encoder, tag clause)
    profile: 'krea2',
    diagnosticsEnabled: true,
    sheetCommandMode: 'Detailed',
    // lastInjectionPreview retired in v6 (state injection removed; debug
    // preview is built on demand from the live lorebook in the diagnostics
    // panel — see renderSettings).

    // v6.1 — Refresh button settings
    refreshContextTurns: 20,         // chat-tail size sent to AI during a refresh (5–50)
    refreshDebounceMs: 30000,        // per-character lockout after successful refresh
    worldChatMap: {},
    pinnedCharacters: {},
    recallCharacters: {},
    lastSyncStatus: 'No sync yet',
    lastSyncAt: 0,
    sessionPacketCount: 0,
    recentWarnings: [],
    // ── v5.4 miss tracking (escalating depth-1 reminder) ──
    consecutiveMisses: 0,            // streak of recent turns with no vir block
    totalMisses: 0,                  // lifetime counter across all chats (debug aid)
    // ── v5.5 dialogue colour application ──
    dialogueColorEnabled: false,     // colour the .name_text label per voice_lock.dialogue_color
};
const MAX_RECENT_WARNINGS = 10;
let processingQueue = Promise.resolve();
let sessionPacketCount = 0;

// v6 — three templates (Compact / Standard / Detailed). Mixing templates across
// characters confuses the AI; the chosen template applies to the whole chat.
// Per-character control is via the Refresh button (one-off re-emit of that char).
const VIR_TEMPLATE_MODES = {
    Compact: {
        label: 'Compact',
        budgetTokens: 128,
        summary: 'Lowest-token mode. Minimum fields for stable continuity.',
        rules: [
            'Use the minimum identity facts needed for visual stability: species, age, hair, eyes, skin tone, outfit summary, pose, expression.',
            'On create: emit only the most identity-load-bearing fields. Skip nested cosmetics (brow_lash, lips_teeth, body_material, hands_feet, marks beyond distinguishing).',
            'On update: emit only fields that visibly changed this turn.',
            'Compress with commas; one short sentence per character block when possible.',
            'Omit decorative or interpretive wording.',
        ],
    },
    Standard: {
        label: 'Standard',
        budgetTokens: 192,
        summary: 'Balanced default. Full identity anchors, compact phrasing.',
        rules: [
            'On create: emit all stable identity anchors plus current visual state. Skip rarely-imaged cosmetic fields (brow_lash, lips_teeth, body_material).',
            'Compress identity with commas (Identity: ...); list outfit pieces but not material/closure details unless distinguishing.',
            'On update: focus on outfit, pose, expression, condition, exposure, location_context. Do not re-emit stable identity unless repairing a weak field.',
            'Keep values concrete and image-friendly.',
        ],
    },
    Detailed: {
        label: 'Detailed',
        // A cap, not a cost: only rendered text spends tokens. Overflow falls
        // back to the Standard template, which loses detail, so it sits well
        // above real cards. Identity locks, then per-piece clothing state,
        // exposure, removed and holding put a realistic rich card at ~260.
        // The ready-to-copy PIC_LOOK/PIC_WEAR/PIC_BARE rows roughly double the
        // identity block, so the cap leaves room for them on rich cards.
        budgetTokens: 900,
        summary: 'Maximum detail mode. All fields. Strongest visual anchors.',
        rules: [
            'On create or repair: emit every visible identity field with enough specificity for consistent image prompting.',
            'Always emit gender, ethnicity, and age_visible: they lock the pic head-line counts and the face.',
            'Include body_material, brow_lash, lips_teeth, hands_feet, and full non_human details when present.',
            'Outfit pieces include material, color, fit, and closure when known.',
            'Preserve stable identity exactly after creation unless the story explicitly changes it.',
            'On update: focus on changed outfit, pose, expression, condition, exposure, accessories, equipment, and location_context.',
        ],
    },
};

// v6 — backwards-compat: legacy template names auto-resolve to closest match
const TEMPLATE_ALIASES = {
    'VN Director': 'Standard',
    'Image Heavy': 'Detailed',
};
function resolveTemplateMode(mode) {
    const name = typeof mode === 'string' ? mode : (mode?.label || 'Detailed');
    const resolved = TEMPLATE_ALIASES[name] || name;
    return VIR_TEMPLATE_MODES[resolved] || VIR_TEMPLATE_MODES.Detailed;
}

function buildTemplateModeBlock(mode) {
    const m = resolveTemplateMode(mode);
    const rules = Array.isArray(m?.rules) ? m.rules : [];
    return [
        `[VIR TEMPLATE MODE: ${m.label}]`,
        m.summary || '',
        '',
        '[MODE RULES]',
        ...rules.map(rule => `- ${rule}`),
        '[/MODE RULES]',
        '[/VIR TEMPLATE MODE]',
    ].filter(Boolean).join('\n');
}

// v6 — single 256-token cap matching the Detailed renderer's ceiling.
// The renderer may downgrade to 192 (Standard) or 128 (Compact) per the
// user's chosen template, but the AI never has reason to emit more than 256
// — anything past that gets dropped during render. Old 512/380 numbers are
// gone from the contract.
function buildVirBudgetBlock() {
    return [
        '[VIR OUTPUT BUDGET]',
        'Keep each character create/update block ≤ 900 tokens. Hard cap.',
        'Stable identity anchors first, then current visual state.',
        'Cut decoration, repetition, and restated unchanged identity before cutting anchors.',
        'On update: emit only changed fields. Do not restate stable identity unless repairing a weak or missing field.',
        '[/VIR OUTPUT BUDGET]',
    ].join('\n');
}

// ============================================================================
// THE VIR CONTRACT — auto-injected as system prompt every generation
// ============================================================================
// VIR contract — the format directive + per-field detail guidance. Injected
// every generation at IN_CHAT depth 4. Detail level is deliberate: the VIR
// is the source of truth every <pic> tag copies from, so vague fields = a
// character that looks different in every image. The contract teaches the
// model what detail each field needs and why. Preset-level rules (color
// palette, output order, FORBIDDEN/CORRECT) still live in the user's preset.
const VIR_CONTRACT = `[VIR — visual identity registry]
Every reply ends with ONE \`\`\`vir code-fence in the VISIBLE message (never in reasoning / <think> / <details>), after prose, after <pic> tags, after the STATS UPDATE section. If another tracker fence (e.g. \`\`\`rpg) needs the final slot, put \`\`\`vir immediately before it. One line of flat JSON, schema 3:
{"schema":3,"characters":[{"name":"...","action":"create|update",<flat fields>}],"scene":{"location":"...","time":"...","active":"Name1,Name2"},"states":[{"name":"...","position":"...","aftermath":0}],"recall":[]}
Flat name-keyed objects only, never nested. Multi-piece fields (outfit, underwear, accessories, equipment) are ONE semicolon-separated string.

WHY: the VIR is the single source every <pic> copies. A vague field = the image model invents it differently each pic; each field must be specific enough that two pics made hours apart render the SAME character. Write all values in plain simple words a child knows (they feed a small image encoder) — colour + material + item + shape. No literary/rare words, no vague labels ("casual outfit", bare "green eyes").

STABLE FIELDS (emit fully on 'create'; change only when the STORY explicitly causes it):
- full_name: canon/card name, not a nickname.
- species: e.g. "adult human female", "anthro arctic fox male", "slime girl".
- source: REQUIRED. The full canon SHOW/series/franchise/game name the character is from, exactly as an image model would know it (e.g. "Demon Slayer", "Naruto", "One Piece", "Genshin Impact"). This is the showname that triggers the right likeness in every <pic> ("Nezuko Kamado from Demon Slayer"). If the character belongs to no franchise (an OC / your own / {{user}}'s persona), set it to exactly "original character". Never invent, guess, or leave blank.
- age_appearance, height, build: "looks mid-20s", "168 cm", "slim hourglass".
- body_material: WHAT THE BODY IS MADE OF — MANDATORY for any non-human (the #1 wrong-render cause): substance + texture + behaviour. slime→"translucent blue-green gel, jiggly, no skeleton, light refracts through, wet sheen"; dryad→"living bark, birch torso, leaf-and-vine hair, twig fingertips"; ghost→"semi-transparent vapour, lower body fades to mist". Ordinary human → leave empty.

DETAIL FLOOR — fill EVERY anchor, 6-10 concrete attributes per visual field, specific words (chocolate-brown > brown, mid-calf > tall):
- hair: shade + length-to-landmark + texture + styling + parting + fringe + distinguishing detail.
- eyes: shade + secondary tone + shape + size + lashes + distinguishing detail.
- skin: tone + undertone + texture + marks. (fur/scales: colour zones + texture + markings.)
- face_features: nose + cheeks + lips + jaw + chin + ears + brow + micro-features.
- body: shoulders + chest + waist + hips + arms + legs.
- marks: type + size + shape + EXACT placement + colour + healing.
- non_human: type + size + colour + placement + distinguishing detail (ears, tail, horns, wings, lower-body, etc.).

PERSISTENCE (anti-drift): every value persists unchanged until you emit an explicit update. No update this turn = identical to last turn; copy it forward. Fields never silently gain/lose content — an established scar or glasses stays; an item never in the VIR never appears. The VIR records what the story established, not a creative canvas.

CURRENT STATE (update the moment it changes):
- hair_state: how hair sits now ("high ponytail", "wet, flat on shoulders").
- outfit: EVERY piece, semicolon-separated, FULL anchors per piece — colour + material + item + cut/sleeve/neckline + fit + length + closure + detail. Footwear ALWAYS: height + closure + heel + toe. No labels, no 3-anchor stubs.
- underwear: same anchor depth as outfit.
- accessories: type + material + colour + placement + size, per item. Omit the field if none; never invent.
- equipment/holding: same depth ("weathered short sword, dark-brown scabbard, left hip, brass oak-leaf pommel").
- pose: this character's OWN posture only ("standing at counter, right hand flat, looking left"). SELF-ONLY — never mention another character or a touch/contact verb here (no "cupping her chin", "leaning to his ear", "hand on his chest"); who-touches-whom belongs in scene/states, not in pose, so a <pic> never bakes contact into a single character's block.
- expression: simple ("small smile, eyes narrow, head tilted right").
- condition: every visible transient mark now, semicolon-separated ("sweat on brow; smeared lipstick; bruise on left cheek").
- location_context: where they stand/sit.

TRACK {{user}} TOO (overrides the usual skip-the-PC convention) so the player renders consistently in <pic>:
- Include {{user}} by their actual name. First appearance → action:"create" with every field you can establish.
- Draft {{user}}'s look from CURRENT CONTEXT ONLY: (1) active persona if visual, (2) card/scenario/first-message/visible evidence, (3) neutral genre-fit defaults. Never pull from other personas/chats/sessions.
- Never leave {{user}}'s immutables (species, age, build, hair, eyes, skin) blank — pick plausible and KEEP FIXED. Update only on visible change.

ACTIONS: 'create' = first appearance, ALL known fields. 'update' = ONLY changed fields (undress → outfit/underwear/condition). Nothing visual changed → omit that character. {{user}} gets 'create' as soon as the story gives any basis.

[WORLD SIMULATION] Each turn, BEFORE the reply, advance ALL tracked characters — on AND off screen. For each off-screen one: what have they done or suffered since the last scene? The world did not pause. Anything plausible can happen (train, worsen, heal, grieve, get drunk/robbed/arrested/killed, change clothes, lose gear). Base it on their last state, location, goals, personality, conditions, and time elapsed. Any resulting change — stats, outfit, injury, recovery, mood, gear, death — goes into STATS UPDATE and their VIR 'update', same as an on-screen character.

[STATS TRACKER] Stats live in the card/persona; rules in "SYSTEM: Stats"; triggers in "SYSTEM: Stat Events". Never invent stats outside those. EVERY reply, after prose+pics and before \`\`\`vir, emit:
  ─── STATS UPDATE ───
  **Name**
    • Stat old → new — concrete reason (a real event this turn)
If nothing changed for anyone, still emit the header + "*No stats changed this turn.*". Never skip it (a reply without it is malformed). Every bullet needs a real-event reason (no cause = no delta). Use actual names.

[STATS → VISUAL LINK] Any stat delta MUST also update that character's \`\`\`vir transient fields (condition/pose/expression). Immutables (build, body, hair, eyes, marks, body_material) stay locked — stats change appearance-of-state, not anatomy. Baseline mapping (extend via each stat's visual_effect in "SYSTEM: Stats"):
  STR↓ slumped shoulders, arms loose | STR↑ squared shoulders, weight forward
  STA↓ heavy breathing, sweat, pale, leaning for support | STA↑ steady, clear-eyed
  HP↓ the actual injury (bruise/blood/limp), favouring the hurt side
  COMPOSURE↓ tight jaw, wet eyes, shaking | COMPOSURE↑ calm half-smile
  TRUST(X)↑ angled toward X, soft eye contact | TRUST(X)↓ stiff, gaze averted
  AROUSAL↑ flushed, dilated pupils, sweat sheen | AROUSAL↓ clear, no flush
For unlisted stats use visual_effect, else a posture a viewer reads as more/less of it. RECOVERY: when a stat returns to baseline, CLEAR the matching descriptors (don't just stop adding) or the character looks exhausted forever.

[FINAL CHECK] (1) \`\`\`vir present in the VISIBLE reply, after prose/pics/STATS, correct slot vs other trackers? (2) STATS UPDATE section just before it? (3) every moved stat has a real-event reason? (4) every moved stat mirrored into that char's vir condition/pose/expression? (5) no change → "*No stats changed this turn.*" still emitted? A block that exists only in reasoning does NOT count — it must be in the final visible message.`;

// ============================================================================
// SETTINGS / LOGGING
// ============================================================================
// Returns the live settings object and fills missing defaults in place. The
// old version built a new object on every call, so `const st = settings()`
// followed by any helper that called settings() (log() does) wrote to a copy
// that was thrown away: the miss-counter reset was lost that way.
function settings() {
    const st = extension_settings[EXT] || (extension_settings[EXT] = {});
    for (const [key, value] of Object.entries(defaultSettings)) {
        if (st[key] === undefined) st[key] = (value && typeof value === 'object') ? structuredClone(value) : value;
    }
    return st;
}
function log(...args)   { if (settings().debug) console.log(`[${EXT}]`, ...args); }
function warn(...args)  { console.warn(`[${EXT}]`, ...args); }
function error(...args) { console.error(`[${EXT}]`, ...args); }

function getChatOverrides() {
    const raw = chat_metadata?.[CHAT_OVERRIDE_KEY];
    const template = resolveTemplateMode(raw?.templateMode).label;
    const hasTemplateOverride = typeof raw?.templateMode === 'string' && !!String(raw.templateMode).trim();
    return {
        disabled: raw?.disabled === true,
        templateMode: hasTemplateOverride ? template : '',
        mergeIntoChatLore: raw?.mergeIntoChatLore === true,
    };
}

function getEffectiveTemplate() {
    return getChatOverrides().templateMode || settings().templateMode || 'Detailed';
}

function isVirDisabledForChat() {
    return settings().enabled !== true ? true : getChatOverrides().disabled === true;
}

// Image profile (manual): 'anima' or 'krea2'. Anything else is Krea2.
const VIR_PROFILES = ['krea2', 'anima'];
function getProfile() {
    const p = String(settings().profile || '').toLowerCase();
    return p === 'anima' ? 'anima' : 'krea2';
}
function profileLabel(p) { return p === 'anima' ? 'Anima' : 'Krea2'; }
// Applies a profile the way the dropdown does: setting, re-render of this chat's cards, status, list.
async function applyProfile(name) {
    settings().profile = VIR_PROFILES.includes(name) ? name : 'krea2';
    saveSettingsDebounced();
    await rerenderCurrentWorldForProfile();
    await updateStatus();
    await renderCharacterList();
}
// The profile follows the chat-completion preset's name (same rule as Image Auto Generation): "Anima" -> anima,
// "Krea" -> krea2, any other name keeps the current pick. A Krea2 profile left under the Anima preset meant no
// PIC_LOOK_SHORT and no PIC_TAG rows for the Anima preset to copy (Albedo and Raiden chats, 2026-11-04).
function profileForPreset(presetName) {
    const n = String(presetName || '');
    if (/anima/i.test(n)) return 'anima';
    if (/krea/i.test(n)) return 'krea2';
    return '';
}
async function followPreset(presetName) {
    const want = profileForPreset(presetName);
    if (!want || want === getProfile()) return false;
    await applyProfile(want);
    return true;
}

async function setChatOverrides(nextOverrides) {
    if (typeof chat_metadata !== 'object' || !chat_metadata) return false;
    const normalized = {
        disabled: nextOverrides?.disabled === true,
        templateMode: nextOverrides?.templateMode ? resolveTemplateMode(nextOverrides.templateMode).label : '',
        mergeIntoChatLore: nextOverrides?.mergeIntoChatLore === true,
    };
    if (!normalized.disabled && !normalized.templateMode && !normalized.mergeIntoChatLore) {
        delete chat_metadata[CHAT_OVERRIDE_KEY];
    } else {
        chat_metadata[CHAT_OVERRIDE_KEY] = normalized;
    }
    try {
        await saveMetadata();
    } catch (e) {
        warn('saveMetadata failed', e);
    }
    return true;
}

// Per-chat VIR data (recall turns, pins) lives in the chat's own metadata, so a VIR turn rewrites only that chat's
// file instead of the whole settings.json. Old entries in the settings maps move over the first time their chat is
// opened; other worlds keep reading them from settings until then.
const CHAT_VIR_KEY = 'ff4Vir';
// Old recall lists also stored fact sentences ("Sora's hat is on the table") as if they were names.
const isRecallName = name => /^[^.!?,;:]{1,40}$/.test(name) && name.trim().split(/\s+/).length <= 4;
function chatVirData(worldName) {
    if (!worldName || !getCurrentChatId() || !chat_metadata || worldName !== currentWorldName()) return null;
    const existing = chat_metadata[CHAT_VIR_KEY];
    if (existing && typeof existing === 'object') {
        existing.recall = existing.recall || {};
        existing.pinned = Array.isArray(existing.pinned) ? existing.pinned : [];
        existing.world = worldName;
        return existing;
    }
    const old = settings();
    const oldRecall = old.recallCharacters?.[worldName] ?? {};
    const oldPinned = old.pinnedCharacters?.[worldName];
    const data = {
        world: worldName,
        recall: Object.fromEntries(Object.entries(oldRecall).filter(([name, turns]) => isRecallName(name) && Number(turns) > 0)),
        pinned: Array.isArray(oldPinned) ? [...oldPinned] : oldPinned ? Object.keys(oldPinned) : [],
    };
    chat_metadata[CHAT_VIR_KEY] = data;
    if (worldName in (old.recallCharacters || {}) || worldName in (old.pinnedCharacters || {})) {
        delete old.recallCharacters?.[worldName];
        delete old.pinnedCharacters?.[worldName];
        saveSettingsDebounced();
    }
    saveMetadataDebounced();
    return data;
}
function recallOf(worldName) {
    return chatVirData(worldName)?.recall || settings().recallCharacters?.[worldName] || {};
}
function recallForWrite(worldName) {
    const data = chatVirData(worldName);
    if (data) return data.recall;
    const st = settings();
    st.recallCharacters = st.recallCharacters || {};
    return (st.recallCharacters[worldName] = st.recallCharacters[worldName] || {});
}
function saveVirData(worldName) {
    if (chatVirData(worldName)) saveMetadataDebounced();
    else saveSettingsDebounced();
}
// worldChatMap values are plain chat ids; older ones were { chatId, integrity, updatedAt }.
const mappedChatId = info => typeof info === 'string' ? info : info?.chatId;

// v6 P2-9 — single canonical surface for pinnedCharacters[worldName].
// Internally treated as a Set (dedup, O(1) membership); persisted as an
// array (JSON-stable). All add/remove paths must go through these helpers
// so we can't accidentally mix array and Set semantics across call sites.
function getPinnedSet(worldName) {
    const raw = chatVirData(worldName)?.pinned ?? settings().pinnedCharacters?.[worldName];
    return new Set(Array.isArray(raw) ? raw : (raw ? Object.keys(raw) : []));
}
function persistPinnedSet(worldName, set) {
    const data = chatVirData(worldName);
    if (data) { data.pinned = [...set]; saveMetadataDebounced(); return; }
    const st = settings();
    st.pinnedCharacters = st.pinnedCharacters || {};
    st.pinnedCharacters[worldName] = [...set]; // marshalled to array for JSON
    saveSettingsDebounced();
}
function pinCharacter(worldName, name) {
    const set = getPinnedSet(worldName);
    if (set.has(name)) return false;
    set.add(name);
    persistPinnedSet(worldName, set);
    return true;
}
function unpinCharacter(worldName, name) {
    const set = getPinnedSet(worldName);
    if (!set.has(name)) return false;
    set.delete(name);
    persistPinnedSet(worldName, set);
    return true;
}
function uniqueClean(values) {
    return [...new Set((values || []).map(v => String(v || '').trim()).filter(Boolean))];
}

// "identity kept" notes are information, not failures: a sync that only
// produced them is reported as a success.
const INFO_WARNING_RE = /^identity kept for /i;
function noteSyncStatus(message, warnings = [], isError = false) {
    const st = settings();
    st.lastSyncStatus = message;
    st.lastSyncAt = Date.now();
    const list = Array.isArray(st.recentWarnings) ? [...st.recentWarnings] : [];
    if (warnings.length) list.unshift(...uniqueClean(warnings));
    if (isError) list.unshift(`ERROR: ${message}`);
    st.recentWarnings = list.slice(0, MAX_RECENT_WARNINGS);
    saveSettingsDebounced();
    updateStatus();
}

// ============================================================================
// WORLD RESOLUTION
// ============================================================================
function hashString(value) {
    let hash = 0;
    const text = String(value || '');
    for (let i = 0; i < text.length; i++) hash = ((hash << 5) - hash + text.charCodeAt(i)) | 0;
    return Math.abs(hash).toString(36);
}
function safeNamePart(value) {
    return String(value || 'chat').replace(/\.[^/.]+$/, '').replace(/[<>:"/\\|?* -]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 90) || 'chat';
}
function isVirWorldName(name) {
    return String(name || '').startsWith(WORLD_PREFIX);
}
function isUsingMergedChatLore() {
    const bound = chat_metadata?.[WI_METADATA_KEY];
    return settings().bindToChat === true
        && getChatOverrides().mergeIntoChatLore === true
        && !!bound
        && !isVirWorldName(bound)
        && (world_names || []).includes(bound);
}
function currentWorldName() {
    const chatId = getCurrentChatId();
    if (!chatId) return null;
    const stableId = chat_metadata?.integrity || chatId;
    const suffix = hashString(stableId);
    const bound = chat_metadata?.[WI_METADATA_KEY];
    if (isUsingMergedChatLore()) return bound;
    if (bound && isVirWorldName(bound) && (world_names || []).includes(bound)) return bound;
    const existing = (world_names || []).find(n => String(n).startsWith(WORLD_PREFIX) && String(n).endsWith(`-${suffix}`));
    if (existing) return existing;
    // ST recreates a deleted chat under the SAME file name when the card still
    // points at it, so a name-only match would hand the new chat the old
    // chat's lorebook (its look rows, scene and memory books). The map entry
    // must carry the integrity of the chat that made the world.
    const mapped = settings().worldChatMap || {};
    const integrity = chat_metadata?.integrity;
    const fromMap = Object.entries(mapped).find(([w, info]) => mappedChatId(info) === String(chatId)
        && !!integrity && info?.integrity === integrity && (world_names || []).includes(w));
    if (fromMap) return fromMap[0];
    return `${WORLD_PREFIX}${safeNamePart(chatId)}-${suffix}`;
}
function rememberWorldChat(worldName, chatId = getCurrentChatId()) {
    if (!worldName || !chatId || !isVirWorldName(worldName)) return;
    const st = settings();
    st.worldChatMap = st.worldChatMap || {};
    const integrity = chat_metadata?.integrity || '';
    const cur = st.worldChatMap[worldName];
    if (mappedChatId(cur) === String(chatId) && (cur?.integrity || '') === integrity) return;
    // 6.12.0: a fresh branch still points at its parent's lorebook. Opening the branch used to hand the parent's book
    // to the branch chat, so deleting either chat deleted the other's book. The branch gets its own copy at its first
    // reply (historyAdoptChat); until then the parent keeps the book.
    const hist = chat_metadata?.[HISTORY_KEY];
    if (cur && hist && hist.owner && hist.owner !== integrity && hist.world === worldName) return;
    st.worldChatMap[worldName] = { chatId: String(chatId), integrity };
    saveSettingsDebounced();
}
// Map entries for lorebooks that are gone from disk (archived or deleted
// outside ST) would otherwise sit in settings forever.
function pruneStaleWorldRecords() {
    const st = settings();
    const onDisk = new Set(world_names || []);
    let pruned = 0;
    for (const key of ['worldChatMap', 'pinnedCharacters', 'recallCharacters']) {
        for (const w of Object.keys(st[key] || {})) {
            if (isVirWorldName(w) && !onDisk.has(w)) { delete st[key][w]; pruned++; }
        }
    }
    if (pruned) { saveSettingsDebounced(); log(`pruned ${pruned} settings record(s) of missing VIR lorebooks`); }
    return pruned;
}

function syncChatLorebookUi(boundWorldName = chat_metadata?.[WI_METADATA_KEY] || '') {
    const worldName = String(boundWorldName || '');
    const hasWorld = worldName && Array.isArray(world_names) && world_names.includes(worldName);
    document.querySelectorAll('.chat_lorebook_button').forEach(el => {
        el.classList.toggle('world_set', !!hasWorld);
    });
}

function notifyLoreOperation(message, title = 'FF4 VIR') {
    if (typeof toastr !== 'undefined' && message) {
        toastr.info(message, title, { timeOut: 3500 });
    }
}

function isManagedVirEntry(entry) {
    if (!entry) return false;
    if (entry.comment === RULES_ENTRY_COMMENT || entry.comment === RECOVERY_ENTRY_COMMENT ||
        entry.comment === 'FF4 FF4_STATE' || entry.comment === 'FF4 VIR Roster' ||
        entry.comment === SCENE_ENTRY_COMMENT || entry.comment === PICBLOCK_ENTRY_COMMENT) return true;
    return /^VIR:\s*/i.test(String(entry.comment || '')) && /\[ACTIVE VIR:/i.test(String(entry.content || ''));
}

async function clearVirEntriesFromWorld(worldName) {
    const data = await loadWorldInfo(worldName);
    if (!data) return 0;
    const entries = getEntries(data);
    let removed = 0;
    for (const [uid, entry] of Object.entries(entries)) {
        if (!isManagedVirEntry(entry)) continue;
        delete entries[uid];
        removed++;
    }
    if (removed > 0) {
        await saveWorldInfo(worldName, data, true);
        await updateWorldInfoList();
    }
    const chatData = chatVirData(worldName);
    if (chatData) { chatData.recall = {}; chatData.pinned = []; saveMetadataDebounced(); }
    delete settings().pinnedCharacters?.[worldName];
    delete settings().recallCharacters?.[worldName];
    saveSettingsDebounced();
    return removed;
}

async function resolveChatLoreConflict(boundWorldName) {
    const choice = await Popup.show.confirm(
        'FF4 VIR chat lore conflict',
        `This chat already uses the chat lorebook <b>${escapeHtml(boundWorldName)}</b>.<br><br>` +
        `FF4 VIR cannot take the same chat-lore slot without a decision.<br><br>` +
        `Choose one:<br>` +
        `1. Switch FF4 VIR to global mode.<br>` +
        `2. Merge FF4 VIR entries into the existing chat lorebook.`,
        {
            okButton: false,
            cancelButton: 'Cancel',
            customButtons: [
                { text: 'Switch to global mode', result: POPUP_RESULT.CUSTOM1, classes: ['menu_button'] },
                { text: 'Merge into existing chat lore', result: POPUP_RESULT.CUSTOM2, classes: ['menu_button'] },
            ],
        },
    );
    if (choice === POPUP_RESULT.CUSTOM1) {
        settings().bindToChat = false;
        saveSettingsDebounced();
        await setChatOverrides({ ...getChatOverrides(), mergeIntoChatLore: false });
        notifyLoreOperation(`FF4 VIR switched to global mode because this chat already uses "${boundWorldName}" as chat lore.`);
        return 'global';
    }
    if (choice === POPUP_RESULT.CUSTOM2) {
        await setChatOverrides({ ...getChatOverrides(), mergeIntoChatLore: true });
        notifyLoreOperation(`FF4 VIR will merge into the existing chat lorebook "${boundWorldName}" for this chat.`);
        return 'merge';
    }
    notifyLoreOperation(`FF4 VIR did not attach because this chat already uses "${boundWorldName}" as chat lore.`);
    return 'cancel';
}

// ============================================================================
// LOREBOOK HELPERS
// ============================================================================
function getEntries(data) {
    if (!data) return {};
    if (data.entries && typeof data.entries === 'object') return data.entries;
    return data.entries = {};
}
function nextUid(data) {
    const entries = getEntries(data);
    const ids = Object.keys(entries).map(k => parseInt(k, 10)).filter(n => !isNaN(n));
    return ids.length ? Math.max(...ids) + 1 : 0;
}
function makeEntry({ uid, key, comment, content, constant = false, disable = false, order = 100, depth = 4, position = 4, excludeRecursion = false, preventRecursion = false }) {
    return {
        uid, key: Array.isArray(key) ? key : [key],
        keysecondary: [], comment: String(comment || ''),
        content: String(content || ''), constant, disable,
        order, depth, position, probability: 100, useProbability: true,
        addMemo: true, selective: true, group: '', groupOverride: false, groupWeight: 100,
        scanDepth: null, caseSensitive: null, matchWholeWords: null, useGroupScoring: null,
        automationId: '', role: null, sticky: null, cooldown: null, delay: null,
        excludeRecursion, preventRecursion,
    };
}

function enforceVirRecursionFlags(entry) {
    if (!entry) return entry;
    entry.excludeRecursion = true;
    entry.preventRecursion = true;
    entry.scanDepth = 3;
    return entry;
}

function isUserVirEntry(entry) {
    if (!entry || !Array.isArray(entry.key)) return false;
    return entry.key.includes('{{user}}');
}

// ============================================================================
// VIR CONTENT GENERATION
// ============================================================================
// "none"/"unknown" answers are real for these fields (a clean-shaven man, no
// makeup), but printing them wastes a row and pushes an empty/negative token
// toward the prompt, which pic_law bans. Drop them instead. Declared here
// because compactValue below needs it.
const VIR_NIL_RE = /^\s*(none|no|n\/?a|nothing|nil|nada|empty|unknown|unspecified|—|-)\s*$/i;

function textValue(value) {
    if (Array.isArray(value)) return value.map(textValue).filter(Boolean).join('; ');
    if (value && typeof value === 'object') return Object.entries(value).filter(([, v]) => v).map(([k, v]) => `${k}: ${textValue(v)}`).join('; ');
    return String(value || '').trim();
}
function compactValue(value) {
    const text = textValue(value);
    if (!text) return '';
    // Drop placeholder segments inside a list: a stored build of
    // "unknown; unknown; lean" was reaching the image encoder verbatim as
    // "He has a unknown; unknown; lean build". Only a whole segment counts, so
    // a real phrase like "unknown origin tattoo" survives.
    const parts = text.split(';').map(s => s.trim()).filter(s => s && !VIR_NIL_RE.test(s));
    return parts.join('; ');
}
function compactPiece(piece) {
    if (typeof piece === 'string') return piece.trim();
    if (!piece || typeof piece !== 'object') return '';
    const slot = piece.slot ? `[${piece.slot}] ` : '';
    const main = [
        piece.color_shade || piece.color,
        piece.material,
        piece.item_type || piece.type || piece.item,
        piece.cut_or_style || piece.cut || piece.style,
        piece.fit, piece.distinguishing_detail || piece.detail, piece.condition,
    ].filter(Boolean).join(' ');
    return `${slot}${main}`.trim();
}
function compactList(label, items) {
    if (!Array.isArray(items) || !items.length) return [];
    return items.map((item, index) => `${label}${index + 1}: ${compactPiece(item) || compactValue(item)}`)
        .filter(line => !line.endsWith(': '));
}

function splitPackedFacts(value) {
    return String(value || '').split(/[;,]/).map(s => s.trim()).filter(Boolean);
}

function genderPronoun(vir) {
    // Prefer the explicit gender field. Falling back to scraping species was
    // the only source before, and a plain "human" species yielded "they" —
    // which also left the pic head-line counts with nothing to lock onto.
    const explicit = String(vir.gender || vir.sex || '').toLowerCase();
    const sp = String(vir.species || vir.species_class || '').toLowerCase();
    for (const src of [explicit, sp]) {
        if (!src) continue;
        if (/\b(female|girl|woman|mare|hen|doe|vixen|she)\b/.test(src)) return 'she';
        if (/\b(male|man|boy|stallion|cock|buck|he)\b/.test(src)) return 'he';
    }
    return 'they';
}

function canonicalCharacterName(name, vir = {}) {
    return compactValue(vir.full_name || vir.canon_name || vir.display_name || vir.original_name || name);
}

function canonicalSourceName(vir = {}) {
    return compactValue(vir.source || vir.franchise || vir.series || vir.show || vir.game || vir.vn || vir.origin);
}

function isOriginalSource(src) {
    return /^(original character|original|oc|own character|custom character|user original)$/i.test(String(src || '').trim());
}

function buildPicIdentity(name, vir = {}) {
    const fullName = canonicalCharacterName(name, vir);
    const source = canonicalSourceName(vir);
    if (!fullName && !source) return '';
    if (!source) return fullName;
    if (isOriginalSource(source)) return `${fullName}, an original character`;
    return `${fullName} from ${source}`;
}

// Booru-style canon tag for the Anima tag clause: "margaret nearl (arknights)".
// A tag the model stored (canon_tag) wins, because the mechanical form gets
// Japanese name order and series titles wrong; originals have no tag.
function mechanicalPicTag(name, vir = {}) {
    const source = canonicalSourceName(vir);
    if (!source || isOriginalSource(source)) return '';
    const clean = s => String(s || '')
        .replace(/"[^"]*"|'[^']*'|\([^)]*\)|\[[^\]]*\]/g, ' ')
        .replace(/[,;]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase();
    const full = clean(canonicalCharacterName(name, vir) || name);
    const src = clean(source);
    if (!full || !src) return '';
    return `${full} (${src})`;
}
function buildPicTagLine(name, vir = {}) {
    const stored = dropNil(vir.canon_tag);
    if (stored) return String(stored).trim().toLowerCase();
    return mechanicalPicTag(name, vir);
}

// Anatomy is stored whole, but a pic may only show what the current clothing
// leaves bare: nipple/areola words need a bare chest, genital words a bare
// crotch. Breast/butt size and shape are silhouettes and always pass.
// "vagina" was missing: stored as anatomy it passed the silhouette filter and reached every clothed PIC_LOOK
// (Inami, Aoi, Rowena, Luthecia chats 2026-11-01), drawing a crotch slit through shorts.
const GENITAL_FRAGMENT_RE = /\b(penis|cock|shaft|glans|foreskin|circumcised|uncut|erect\w*|flaccid|testic\w*|balls|scrotum|vulva|vagina\w*|labia|pussy|clit\w*|pubic|semen|cum|anus|anal|rectum|butthole|asshole|perineum|taint|endow\w*|well-hung|hung|girth|manhood|member|bulge|dick|bush|pubes|landing strip|mound|happy trail)\b/i;
const GENITAL_NOUN_RE = /\b(penis|cock|shaft|foreskin|testic\w*|balls|scrotum|vulva|vagina\w*|labia|pussy|clit\w*|pubic)\b/i;
const NIPPLE_FRAGMENT_RE = /\b(nipples?|areolae?|areolas)\b/i;

function getBareRegions(vir) {
    const outfit = [].concat(vir.outfit || vir.outfit_layers || []).map(x => compactPiece(x) || compactValue(x)).join(' ; ');
    const exposure = String(compactValue(vir.exposure || vir.visible || vir.coverage) || '').toLowerCase();
    const nude = /^\s*(naked|nude|fully nude|completely nude)\s*$/im.test(outfit.replace(/\s*;\s*/g, '\n'))
        || /\b(fully nude|completely nude|naked|nude)\b/.test(exposure);
    return {
        // 6.9.0: "upper chest" (collarbone, a low neckline) is not a bare chest; it used to strip the coverage words
        // from a dress line and Anima drew the breasts out (Vernya test chat, 2026-11-05).
        chest: nude || /\b(breasts?|nipples?|areolae?|topless|bare chest)\b/.test(exposure) || /(?<!\bupper )(?<!\bbare )\bchest\b/.test(exposure.replace(/\bupper chest\b/g, 'collarbone')),
        crotch: nude || /\b(crotch|groin|genitals?|penis|cock|vulva|pussy|bottomless|pubic)\b/.test(exposure),
    };
}

function gateAnatomyText(text, bare) {
    const value = compactValue(text);
    if (!value) return '';
    return String(value).split(/\s*[,;]\s*/).filter(fragment => {
        // "erect nipples" is chest state; a bare "fully erect" is genital state.
        if (NIPPLE_FRAGMENT_RE.test(fragment) && !GENITAL_NOUN_RE.test(fragment)) return bare.chest;
        if (GENITAL_FRAGMENT_RE.test(fragment)) return bare.crotch;
        return true;
    }).join(', ');
}

// ── Ready-to-copy pic rows ──────────────────────────────────────────────────
// The model drifted when it assembled a LOOK from ~15 card rows every turn:
// reordered, merged, dropped and duplicated fragments. These rows hand it the
// finished text in a fixed, encoder-friendly order so a pic only copies them.
// Skin, hair, eyes and face lead because the encoder weights the opening most.
const NEGATIVE_FRAGMENT_RE = /^\s*(no|none|not|without|never|lacks?|n\/a)\b|\bnone visible\b|\bno (visible )?[a-z]+/i;
// Numeric heights are story bookkeeping and a dead token to the encoder; the
// IDENTITY round-trip files "about two metres" under build, so filter here.
const NUMERIC_HEIGHT_RE = /\b(\d+(\.\d+)?\s*(cm|m|ft|feet|foot|in|inches)\b|(one|two|three|four|five|six|seven)[- ](metres?|meters?|feet|foot)\b|\d+'\s*\d*)/i;

function picFragments(values) {
    const seen = new Set();
    const out = [];
    for (const value of values) {
        for (const fragment of String(compactValue(value) || '').split(/\s*[,;]\s*/)) {
            const f = fragment.trim().replace(/\.+$/, '');
            // Weak models leave template words behind ("eyes", "<fur colour>").
            if (!f || VIR_NIL_RE.test(f) || NEGATIVE_FRAGMENT_RE.test(f) || /^(eyes?|hair|skin|fur|face|build|body|species|outfit)$/i.test(f) || /[<>]/.test(f)) continue;
            const key = f.toLowerCase();
            if (seen.has(key)) continue;
            seen.add(key);
            out.push(f);
        }
    }
    return out;
}

function isRegionFragment(fragment) {
    return GENITAL_FRAGMENT_RE.test(fragment) || NIPPLE_FRAGMENT_RE.test(fragment);
}

// One fragment per body region: the same chest named three times ("enormous
// heavy breasts ... heavy breasts with slight sag ... large heavy soft breasts")
// made Krea2 bare it or draw a second body. First mention wins, and the
// anatomy silhouette is listed first so the anatomy lock is the one kept.
const SPECIES_COVER_RE = /\b(fur|furred|scales|scaled|hide|feathers?|plating|chitin|slime|muzzle|snout|horns?|tusks?|fangs|wings?|tail|hooves|claws?|paws?|antennae|tentacles?)\b/i;
const LOOK_REGIONS = [
    /\b(breasts?|bust|boobs?|chest|tits)\b/i,
    /\b(skin|fur|scales|complexion|hide)\b/i,
    /\blips?\b/i,
    /\bwaist\b/i,
    /\bhips?\b/i,
    /\b(butt|ass|rear|buttocks|backside)\b/i,
    /\bthighs?\b/i,
    /\b(belly|stomach|abs|abdomen|tummy)\b/i,
];
// Emotion and posture are live state; stored in a face field they froze one
// expression into every pic.
const LOOK_STATE_RE = /\b(expression|smil\w*|frown\w*|emotionless|posture|hunched|withdrawn|glar\w*|pout\w*|scowl\w*|grin\w*)\b/i;
// A fragment of size words with no noun ("large even soft", left when the
// anatomy noun was scrubbed) reached every pic as loose tags.
// Descriptors that say "nothing special" draw nothing and cost tokens.
const ROW_NOISE_RE = /^(?:bare face|plain face|natural face|bare|unpainted nails|plain nails|natural nails|short nails|average lashes|normal lashes|average (?:hands|feet|face|nose|lips|brows|eyes)|ordinary (?:hands|feet|face)|normal (?:hands|feet|face)|no [\w ]+|none|standard \w+)$/i;
// 6.20.0: words that say a human part is human ("a human face", "human hands with short nails", "human-sized"),
// bare feet (clothes state, the wears line owns it) and a height against a named person (the SIZE line owns it).
// A weak model fills non_human, hands_feet and size_class with them, and the stored identity line then differed
// from the sentence the same model wrote in its first picture. Claws, paws and "taller than a human" stay.
const LOOK_FILLER_RE = /^(?:(?:an? )?human(?:[- ]sized| (?:face|body|skin|size|hands?|feet|ears|legs|arms)(?: and (?:human )?(?:hands?|feet))?)(?: with (?:short|trimmed|plain|clean|neat|normal) (?:finger)?nails)?|bare ?feet|barefoot)$/i;
const LOOK_REL_HEIGHT_RE = /\b(?:shorter|taller|smaller|bigger) than [A-Z][a-z]/;
const isLookFiller = f => LOOK_FILLER_RE.test(f) || LOOK_REL_HEIGHT_RE.test(f);
const BARE_ADJ_FRAGMENT_RE = /^(?:(?:very|quite|rather|large|big|small|even|soft|firm|tight|smooth|round|full|thick|thin|long|short|wide|narrow|heavy|light|pale|dark|deep|and)\s*)+$/i;
// Marks under clothing (a beauty spot under the breast) belong to PIC_BARE,
// not to the look row copied into clothed pictures.
const HIDDEN_MARK_RE = /\b(breasts?|boobs?|nipples?|areolae?|groin|pubic|crotch|butt|buttocks?|ass|inner thighs?|hips?|belly|stomach|navel|anus|pussy|penis|cock|torso|ribs?)\b/i;
// Fields stored as attribute lists ("chestnut brown, medium length, wavy, loose
// past shoulders"; "fair"; "full plump lips, soft pink") reached pictures as loose
// tags with no noun. Rendered as one phrase so Krea knows what is brown.
const HAIR_TAIL_RE = /\b(worn|loose|tied|falling|resting|pulled|swept|parted|in an?|with|over|past|down|up|combed|styled|slicked|braided|plaited|gathered|tucked|hanging|framing|brushed|cut|shaved|undercut|to (?:her|his|their|the))\b/i;
const HAIR_NOUN_RE = /\b(hair|bald|hairless|mane|fur|dreadlocks|afro|mohawk|buzz ?cut|crew cut|pixie cut|undercut)\b/i;
function hairPhrase(hair) {
    const s = compactValue(hair);
    if (!s) return s;
    const frags = s.split(/\s*[,;]\s*/).filter(Boolean);
    const head = [], tail = [];
    for (const f of frags) ((tail.length || HAIR_TAIL_RE.test(f) || f.split(/\s+/).length > 3) ? tail : head).push(f);
    // "dark brown, short, slightly wavy, bare forehead with hair pushed back": the noun sat only in the fringe
    // fragment, so the colour and length words stayed loose, "short" fell to the bare-adjective filter and
    // "dark brown" was dropped as a duplicate of the eye colour. The row reached the picture with no hair colour
    // and the man was drawn blonde in eight pictures (Luthecia chat, 2026-11-01). The noun must be in the head.
    if (!head.length) return HAIR_NOUN_RE.test(s) ? s : s + ' hair';
    if (HAIR_NOUN_RE.test(head.join(' '))) return s;
    return [head.join(' ') + ' hair', ...tail].join(', ');
}
const EYE_COLOUR_RE = /^(?:(?:light|dark|pale|deep|bright|soft|warm|cool|icy|ice|sky|steel|forest|sea|muted|vivid)\s+)?(?:brown|blue|green|grey|gray|hazel|amber|black|violet|purple|red|gold|golden|silver|teal|turquoise|crimson|pink|yellow|orange|white|emerald|sapphire|ruby|chestnut|honey|lilac|lavender|aqua|cyan|magenta|scarlet|copper|bronze|jade|olive|navy|indigo|azure)(?:-(?:brown|green|grey|gray|blue|gold))?$/i;
function eyesPhrase(eyes) {
    const s = compactValue(eyes);
    if (!s) return s;
    if (/\beyes?\b/i.test(s)) {
        // "half-closed almond eyes, light brown": the colour after the comma reached the picture
        // as a loose colour word beside the hair. Bare colours move in front of the eyes fragment.
        if (!s.includes(',')) return s;
        const parts = s.split(/\s*,\s*/).filter(Boolean);
        const ei = parts.findIndex(p => /\beyes?\b/i.test(p));
        const colours = parts.filter((p, i) => i !== ei && EYE_COLOUR_RE.test(p));
        if (ei < 0 || !colours.length) return s;
        const rest = parts.filter((p, i) => i !== ei && !EYE_COLOUR_RE.test(p));
        return [colours.join(' ') + ' ' + parts[ei], ...rest].join(', ');
    }
    const m = /\b(behind|under|beneath|framed by|with)\b/i.exec(s);
    return m ? s.slice(0, m.index).trim() + ' eyes ' + s.slice(m.index) : s + ' eyes';
}
function skinPhrase(skin) {
    const s = compactValue(skin);
    if (!s || /\b(skin|fur|scales|complexion|hide|chitin|plating|bark|feathers?|tone|toned|skinned)\b/i.test(s)) return s;
    return s.split(/\s*[,;]\s*/).filter(Boolean).map((f, i) => i === 0 ? f + ' skin' : f).join(', ');
}
function lipsPhrase(lips) {
    const s = compactValue(lips);
    if (!s) return s;
    // "sharp canines" slipped past the teeth filter and became "full sharp canines lips" (Rowena).
    const frags = s.split(/\s*[,;]\s*/).filter(f => f && !/\b(teeth|tooth|fangs?|tusks?|canines?|incisors?|molars?)\b/i.test(f));
    if (!frags.length) return '';
    const bare = frags.filter(f => !/\b(lips?|mouth|smile)\b/i.test(f) && f.split(/\s+/).length <= 3);
    const named = frags.filter(f => /\b(lips?|mouth)\b/i.test(f));
    if (!named.length) return frags[0] + ' lips';
    const first = bare.length ? named[0].replace(/\b(lips?|mouth)\b/i, m => bare.join(' ') + ' ' + m) : named[0];
    return first;
}
// A row that opens "mid twenties, fair skin" told Krea neither man nor woman.
function ageGenderPhrase(vir, v) {
    const age = compactValue(v.age_visible);
    if (age && /\b(woman|man|girl|boy|male|female|lady|gentleman|guy|gal|person|elder|elderly)\b/i.test(age)) return age;
    const p = genderPronoun(vir);
    if (p === 'they') return age;
    const noun = p === 'she' ? 'woman' : 'man', pos = p === 'she' ? 'her' : 'his';
    if (!age) return '';
    if (/\b(teens|twenties|thirties|forties|fifties|sixties|seventies|\d0s)\b/i.test(age)) return `adult ${noun} in ${pos} ${age.replace(/^in\s+(?:her|his|their)\s+/i, '')}`;
    // "mature adult" / "young adult" -> "mature adult woman"
    if (/\badult\b/i.test(age)) return age.replace(/\badult\b/i, m => m + ' ' + noun);
    return `adult ${noun}, ${age}`;
}
function visibleMarks(marks) {
    return picFragments([marks]).filter(f => !HIDDEN_MARK_RE.test(f)).join(', ');
}
const PURE_NUMBER_RE = /^\d+(\.\d+)?$/;

const CUP_RE = /\b([A-Ja-j]{1,3})[- ]?cups?\b(\s+(?:breasts?|bust|chest|tits))?/gi;
// 6.19.0: the size ladder of the Lean presets (flat chest / small / medium / large / huge / gigantic), from the MOSS
// render test of 2026-12-24. A cup letter alone draws too small ("H-cup breasts" came out large), but beside its size
// word it holds or strengthens the size on Krea2 and MOSS; Anima cannot read cup letters. So the Krea2 profile keeps
// the letter and makes sure a size word stands before it, and the Anima profile swaps the letter for the size word.
const CUP_SIZE_WORD_RE = /\b(tiny|small|medium|large|huge|gigantic|massive|enormous|giant|big|petite|flat|modest|ample)\b/i;
function cupSizeWord(letters) {
    const l = String(letters || '').toUpperCase()[0];
    return l <= 'B' ? 'small' : l === 'C' ? 'medium' : l === 'D' ? 'large' : l <= 'G' ? 'huge' : 'gigantic';
}
function normalizeCupWords(s, profile = getProfile()) {
    const keepLetter = profile !== 'anima';
    // Split on ; too: a size word in another fragment ("big ass") made "H cup breasts" lose its size.
    return String(s || '').split(/\s*[,;]\s*/).map(frag => {
        CUP_RE.lastIndex = 0;
        if (!CUP_RE.test(frag)) return frag;
        CUP_RE.lastIndex = 0;
        const hasSize = CUP_SIZE_WORD_RE.test(frag);
        if (keepLetter) {
            // "H cup" -> "gigantic H-cup breasts"; "gigantic teardrop H-cup breasts" stays as written.
            let first = '';
            const out = frag.replace(CUP_RE, (m, l, noun) => { first = first || l; return `${l.toUpperCase()}-cup${noun || ' breasts'}`; });
            return hasSize ? out : `${cupSizeWord(first)} ${out}`;
        }
        // Anima: the size word stays, the cup token goes; a cup without a size word becomes its size word.
        if (hasSize) return frag.replace(CUP_RE, (m, l, noun) => (noun || ' breasts').trim()).replace(/\s{2,}/g, ' ').trim();
        return frag.replace(CUP_RE, (m, l, noun) => `${cupSizeWord(l)}${noun || ' breasts'}`);
    }).join(', ');
}

function buildPicLookLine(name, vir = {}) {
    const v = virExtract(vir);
    // Breast/butt size and shape are silhouettes and belong to the look; the
    // nipple/genital detail waits for PIC_BARE.
    const silhouette = picFragments([v.anatomy]).filter(f => !isRegionFragment(f));
    const bodyHair = picFragments([v.body_hair]).filter(f => !isRegionFragment(f));
    // Identity first (who this is: age, origin, skin, face, eyes, hair, marks),
    // body second, so the words Krea weights most sit at the front of the row.
    // Cup letters render small ("H cup" drew a modest chest on both test
    // seeds); plain size words render the stored size, so they are swapped at
    // render time and the stored row stays as written.
    const cupWords = normalizeCupWords;
    const frags = picFragments([
        v.species, ageGenderPhrase(vir, v), v.ethnicity,
        // 6.9.0: a race's markers (ears, horns, tail, muzzle...), its body material and its size sit right after the
        // origin words, before the skin, so the encoder weights them like the face; they were the last words of a
        // long row before and a long row lost them to the cap.
        v.non_human, v.body_material, v.size_class,
        // A bare colour ("red") in the eyes field reached Anima as a loose tag.
        skinPhrase(v.skin), v.face, eyesPhrase(v.eyes), v.brow_lash, lipsPhrase(v.lips_teeth), v.facial_hair,
        hairPhrase(v.hair), v.hair_state, visibleMarks(v.marks),
        cupWords(silhouette.filter(f => !/^(?:male|female|intersex|futa\w*)$/i.test(f)).join(', ')), cupWords(v.build), cupWords(v.proportions), cupWords(v.body), bodyHair.join(', '),
        v.hands_feet, v.makeup_nails,
    ])
        // Nipple/genital words in body or build ("C-cup breasts with dusky rose
        // areolae", "oversized penis") were copied into every pic and drew them
        // through clothes. Keep the silhouette part, drop the anatomy part.
        .map(f => f.replace(/\s+(?:with|and)\s+[^,]*\b(?:nipples?|areolae?|areolas)\b[^,]*/gi, '').trim())
        .filter(f => f && !isRegionFragment(f))
        .filter(f => !NUMERIC_HEIGHT_RE.test(f) && !PURE_NUMBER_RE.test(f) && !LOOK_STATE_RE.test(f) && !BARE_ADJ_FRAGMENT_RE.test(f) && !ROW_NOISE_RE.test(f) && !isLookFiller(f));
    const usedRegions = new Set();
    // 6.9.0: fur, scales and race markers describe the species, not a body region: "orange fur with a white chest"
    // used to claim the chest region and drop the anthro's "medium breasts".
    const markerFrags = new Set(picFragments([v.non_human, v.body_material]).map(x => x.toLowerCase()));
    const kept = frags.filter(f => {
        if (SPECIES_COVER_RE.test(f) || markerFrags.has(f.toLowerCase())) return true;
        const hits = LOOK_REGIONS.map((re, i) => re.test(f) ? i : -1).filter(i => i >= 0);
        if (!hits.length) return true;
        if (hits.every(i => usedRegions.has(i))) return false;
        hits.forEach(i => usedRegions.add(i));
        return true;
    });
    const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const protectedFrags = new Set([v.species, ageGenderPhrase(vir, v)].map(x => String(x || '').toLowerCase()));
    // A hair fragment is never a duplicate of another row ("dark brown hair" vs "dark brown almond eyes").
    const slim = kept.filter(f => protectedFrags.has(f.toLowerCase()) || HAIR_NOUN_RE.test(f) || !kept.some(o => o !== f && o.length > f.length && new RegExp('\\b' + esc(f) + '\\b', 'i').test(o)));
    const srcHead = canonicalSourceName(vir);
    const head = (srcHead && !isOriginalSource(srcHead) ? buildPicIdentity(name, vir) : originalHead(name, vir)) || name;
    return [head, ...slim].join(', ');
}

// The short identity line (and the PIC_TAG row) are rendered only under the
// Anima image profile; the profile is a manual setting, never read from the
// preset name.
function wantsShortLook() {
    return getProfile() === 'anima';
}

// Short identity line for the Anima preset (Qwen3-0.6B encoder): the big look
// words only, in a fixed order, so the model copies instead of paraphrasing.
function buildPicLookShortLine(name, vir = {}) {
    const v = virExtract(vir);
    const first = value => picFragments([value]).filter(f => !isRegionFragment(f) && !isLookFiller(f))[0] || '';
    const faceWord = (picFragments([v.face]).find(f => /\b(oval|round|heart|square|long|diamond|soft|sharp|angular|muzzle)\b/i.test(f)) || '').trim();
    const silhouetteShort = picFragments([v.anatomy]).filter(f => !isRegionFragment(f) && !/^(?:male|female|intersex|futa\w*)$/i.test(f)).map(f => f.replace(/\s+(?:with|and)\s+[^,]*\b(?:nipples?|areolae?|areolas|sag\w*)\b[^,]*/gi, '').trim());
    const bodyAll = picFragments([normalizeCupWords(v.build), normalizeCupWords(silhouetteShort.join(', ')), normalizeCupWords(v.proportions), normalizeCupWords(v.body)]).filter(f => !isRegionFragment(f) && !NUMERIC_HEIGHT_RE.test(f) && !PURE_NUMBER_RE.test(f) && !BARE_ADJ_FRAGMENT_RE.test(f) && !LOOK_STATE_RE.test(f) && !ROW_NOISE_RE.test(f));
    const escS = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const bodyUnique = bodyAll.filter(f => !bodyAll.some(o => o !== f && o.length > f.length && new RegExp('\\b' + escS(f) + '\\b', 'i').test(o)));
    // 6.9.0: the breast size always makes the cut (it was the fifth body word on rich cards and fell off).
    const CHEST_RE = /\b(breasts?|bust|chest)\b/i;
    // A body word already said by the age phrase ("twenties" beside "adult woman in her twenties") is noise here; the
    // full row drops it through its subset rule, the short row did not.
    const ageText = String(ageGenderPhrase(vir, v) || '');
    const bodyFresh = bodyUnique.filter(f => !new RegExp('\\b' + escS(f) + '\\b', 'i').test(ageText));
    const bodyWords = [...bodyFresh.filter(f => CHEST_RE.test(f)), ...bodyFresh.filter(f => !CHEST_RE.test(f))].slice(0, 4);
    // 6.9.0: a fantasy race or an anthro keeps its species word, up to three markers, its size and its paws in the
    // short row too; the row used to start at the age phrase, so an elf lost her ears under the Anima profile.
    const speciesWord = /^humans?$/i.test(String(compactValue(v.species) || '').trim()) ? '' : compactValue(v.species);
    const markers = picFragments([v.non_human]).filter(f => !isRegionFragment(f) && !isLookFiller(f)).slice(0, 3).join(', ');
    const limbs = speciesWord ? first(v.hands_feet) : '';
    const frags = [speciesWord, ageGenderPhrase(vir, v), v.ethnicity, skinPhrase(v.skin), markers, first(v.size_class), hairPhrase(v.hair), eyesPhrase(v.eyes), faceWord, ...bodyWords, limbs, first(visibleMarks(v.marks))]
        .map(f => compactValue(f)).filter(Boolean);
    const seen = new Set();
    return [name, ...frags.filter(f => { const k = f.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; })].join(', ');
}

// Copied only when the person it compares against is in the same frame; inside
// PIC_LOOK it put an off-frame person into every shot.
function buildPicScaleLine(vir = {}) {
    const v = virExtract(vir);
    return picFragments([v.height_visual]).filter(f => !NUMERIC_HEIGHT_RE.test(f)).join(', ');
}

const TOP_GARMENT_RE = /\b(blouse|shirt|t-shirt|tee|top|sweater|jumper|hoodie|cardigan|jacket|blazer|tunic|camisole|tank|robe|kimono|coat|vest|uniform)\b/i;
const BOTTOM_GARMENT_RE = /\b(skirt|trousers|pants|jeans|shorts|leggings|slacks|hakama)\b/i;
// Only these close with buttons; a t-shirt or sweater just covers.
const BUTTONED_GARMENT_RE = /\b(blouse|dress shirt|button-up|cardigan|jacket|blazer|coat|uniform)\b|(?<!t-)\bshirt\b/i;
const LEG_GARMENT_RE = /\b(trousers|pants|jeans|leggings|slacks|hakama)\b/i;
const FULL_GARMENT_RE = /\b(dress|gown|jumpsuit|overalls|bodysuit|onesie)\b/i;
const GARMENT_STATE_RE = /\b(open|opened|unbuttoned|buttoned|zipped|unzipped|pulled|lifted|raised|hiked|half|undone|off|aside|down|up|untied|tied|torn|ripped|slipped|removed|falling|bunched|rolled|closed|covering|tucked|belted|fastened|laced)\b/i;
// 6.9.0: swimwear, leotards and lingerie cover the body; a one-piece swimsuit used to open the row with
// "completely nude" (Raiden chat, 2026-11-05).
const SWIMWEAR_RE = /\b(swimsuit|swimwear|one-piece|bikini|monokini|tankini|leotard|bodysuit|wetsuit|lingerie|teddy|babydoll|nightgown|negligee|chemise|slip|sarong)\b/i;
const SWIMWEAR_FULL_RE = /\b(swimsuit|swimwear|one-piece|monokini|leotard|bodysuit|wetsuit)\b/i;
const BRA_RE = /\b(bra|bralette|corset|bustier|bikini top)\b/i;
const PANTY_RE = /\b(panties|panty|thong|briefs|boxers|knickers|underwear|bikini bottoms?)\b/i;
const UNDERWEAR_SHOWN_RE = /\b(underwear|bra|panties|panty|thong|lingerie|briefs|boxers|knickers)\b/i;
const COVERED_TOKEN_RE = /^(covered|clothed|fully clothed|dressed|fully dressed)$/i;
const GARMENT_WORD_RE = /\b(blouse|shirt|t-shirt|tee|top|sweater|jumper|hoodie|cardigan|jacket|blazer|tunic|camisole|tank|robe|kimono|coat|vest|uniform|dress|gown|jumpsuit|skirt|trousers|pants|jeans|shorts|leggings|slacks|bra|panties|thong|underwear|lingerie|bikini|apron|corset|stockings|socks|boots|shoes|sneakers|heels|gloves|mask|hat|cap|scarf|collar|towel|sheet|blanket|zip|zipper|buttons?|hem|neckline|sleeves?|straps?|waistband)\b/i;

function buildPicWearLine(vir = {}) {
    const v = virExtract(vir);
    const bare = getBareRegions(vir);
    const pronoun = { she: 'her', he: 'his', they: 'their' }[genderPronoun(vir)];
    // ", worn" means "being worn" but Krea2 draws worn-out cloth: frayed, torn
    // hems on all three test seeds. Drop that plain state word.
    const listOf = value => [].concat(value || []).map(x => compactPiece(x) || compactValue(x))
        .map(p => String(p || '').replace(/,\s*(?:being\s+)?worn(?=\s*(?:,|;|$))/gi, '').trim())
        // Stored rows still carried words the image cleaner or Krea2 misreads:
        // "no bra" loses "no" and draws a bra, "worn open" frays the cloth, and
        // wet words next to clothes draw see-through fabric.
        .map(p => p
            .replace(/\bworn\s+(open|loose|unbuttoned|untucked|low|high)\b/gi, '$1')
            .replace(/\bno bra\b/gi, 'braless')
            .replace(/\bno (?:panties|underwear|knickers)\b/gi, 'bare underneath')
            .replace(/,?\s*\b(?:soaking |dripping |completely |slightly )?(?:wet|soaked|damp|dripping)\b(?:\s+and\s+clinging)?/gi, '')
            .replace(/\s{2,}/g, ' ').replace(/^[,\s]+|[,\s]+$/g, '').trim())
        // A piece whose stored location was appended twice ("a white ribbon in her hair, in her hair").
        .map(p => p.replace(/,\s*([^,;]+?)\s*$/, (m, loc, off, str) => new RegExp('\\b' + loc.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'i').test(str.slice(0, off)) ? '' : m))
        .filter(p => p && !VIR_NIL_RE.test(p) && !/^(removed|taken off|off)$/i.test(p.trim()));
    const nakedRe = /^\s*(naked|nude|fully nude|completely nude)\s*$/i;
    const pieces = listOf(v.outfit);
    const worn = pieces.filter(p => !nakedRe.test(p));
    const exposure = compactValue(v.exposure);
    const nude = pieces.some(p => nakedRe.test(p)) || (!worn.length && /\b(nude|naked)\b/i.test(exposure));
    const hasTop = worn.some(p => TOP_GARMENT_RE.test(p) || FULL_GARMENT_RE.test(p));
    const hasBottom = worn.some(p => BOTTOM_GARMENT_RE.test(p) || FULL_GARMENT_RE.test(p));
    // A stripped character whose outfit still lists a ribbon or a pair of boots is not clothed: the row began
    // "a white ribbon in her hair" and the model wrote "wears a white ribbon", which the Anima encoder drew as a
    // white top on a nude woman (Luthecia chat, 2026-11-01). When nothing covers the chest or the crotch and the
    // exposure says both are bare, the row opens with the nude words the preset template uses.
    const coversBody = worn.some(p => TOP_GARMENT_RE.test(p) || BOTTOM_GARMENT_RE.test(p) || FULL_GARMENT_RE.test(p) || UNDERWEAR_SHOWN_RE.test(p) || SWIMWEAR_RE.test(p));
    // Exposure rows often skip the groin ("face, neck, hands, chest, stomach, hips, legs" for a man in boots only),
    // so one bare region is enough once nothing in the outfit covers the body.
    const nudeNow = nude || (!coversBody && (bare.chest || bare.crotch));

    // A garment with no state let Krea2 open the blouse or bare the rear; pin
    // coverage on every piece that still covers its region.
    // A closing state ("buttoned", "worn") still needs the coverage words: a
    // test hug rendered as sex with the skirt hiked and a sheer blouse once the
    // piece only said "buttoned". Opening states are left exactly as stored.
    const OPENING_STATE_RE = /\b(open|opened|unbuttoned|unzipped|pulled|lifted|raised|hiked|half|undone|off|aside|down|untied|torn|ripped|slipped|removed|falling|bunched|rolled)\b/i;
    const locked = worn.map(piece => {
        if (OPENING_STATE_RE.test(piece)) return piece;
        if (/\bcovering\b/i.test(piece)) {
            // Older stored pieces say "covering her hips"; rear views need the butt named too.
            return BOTTOM_GARMENT_RE.test(piece) && !/\bbutt\b/i.test(piece) ? piece.replace(/(covering \w+ hips)\b/i, '$1 and butt') : piece;
        }
        if (FULL_GARMENT_RE.test(piece) && !bare.chest && !bare.crotch) return `${piece}, closed, covering ${pronoun} chest, hips and butt`;
        // 6.9.0: a low-cut dress (bare chest in exposure) still covers the hips and butt; without the words Krea2 drew a
        // rear view bare below the apron (Vernya test chat, 2026-11-05).
        if (FULL_GARMENT_RE.test(piece) && bare.chest && !bare.crotch) return `${piece}, covering ${pronoun} hips and butt`;
        if (SWIMWEAR_FULL_RE.test(piece) && !bare.chest && !bare.crotch) return `${piece}, covering ${pronoun} chest, hips and butt`;
        if (TOP_GARMENT_RE.test(piece) && !bare.chest) {
            const sheer = /\b(sheer|mesh|see-through|transparent|lace)\b/i.test(piece);
            const opaque = sheer ? '' : 'opaque, ';
            // Krea2 renders light fabric over a large chest as wet and see-through (A/B tested on 3 seeds: only
            // "completely dry" plus a camisole layer kept a light pink blouse opaque at a sink). Women only: on men it
            // added a camisole to white t-shirts and aprons. 6.9.0 briefly dropped these words because the model rarely
            // pasted them; with the [PIC_BLOCK] the wears line is pasted whole (100% in the live test), so they reach the
            // picture again, and Rio's white shirt drew sheer without them (2026-11-05).
            // 6.10.0: swimwear and bras get no camisole layer (a white bikini top was stored with "a white camisole underneath").
            const lightTop = pronoun === 'her' && !sheer && !/\b(camisole|braless|bikini|swimsuit|bra|bralette)\b/i.test(piece)
                && /\b(white|cream|ivory|beige|light|pale|pastel|pink|peach|lavender|lilac|mint|yellow|champagne|nude|baby blue|sky blue)\b/i.test(piece);
            const layer = lightTop ? ', completely dry, a white camisole underneath' : '';
            return BUTTONED_GARMENT_RE.test(piece) && !/\bt-shirt\b/i.test(piece) && !/\bbuttoned\b/i.test(piece)
                ? `${piece}, ${opaque}buttoned closed over ${pronoun} chest${layer}`
                : `${piece}, ${opaque}covering ${pronoun} chest${layer}`;
        }
        if (BOTTOM_GARMENT_RE.test(piece) && !bare.crotch) {
            return LEG_GARMENT_RE.test(piece) ? `${piece}, covering ${pronoun} hips, butt and legs` : `${piece}, covering ${pronoun} hips and butt`;
        }
        return piece;
    });

    // Underwear hidden under clothes was drawn as a second visible outfit, and
    // so as a second copy of the person. List it only when it can be seen.
    // Each piece shows on its own terms: "bra pushed up" reveals the bra, not
    // the panties, and a bare chest means the bra is off or out of the way.
    const mentions = re => re.test(exposure) || /\b(underwear|lingerie)\b/i.test(exposure);
    const underwear = listOf(v.underwear).filter(piece => {
        if (BRA_RE.test(piece)) return mentions(/\b(bra|bralette|corset|bustier)\b/i) || (!hasTop && !bare.chest);
        if (PANTY_RE.test(piece)) return mentions(/\b(panties|panty|thong|briefs|boxers|knickers)\b/i) || (!hasBottom && !bare.crotch);
        return mentions(UNDERWEAR_SHOWN_RE) || (!hasTop && !hasBottom);
    });

    const parts = [];
    if (nudeNow && !underwear.length) parts.push(pronoun === 'her' ? 'completely nude, bare breasts, bare belly' : 'completely nude, bare chest, bare belly');
    parts.push(...locked, ...underwear, ...listOf(v.accessories));
    // Exposure names bare regions; arousal words belong to PIC_BARE.
    for (const fragment of String(exposure || '').split(/\s*[;,]\s*/)) {
        const f = fragment.trim();
        if (!f || COVERED_TOKEN_RE.test(f) || NEGATIVE_FRAGMENT_RE.test(f) || GENITAL_FRAGMENT_RE.test(f)) continue;
        // Bare-region lists ("face; neck; hands; arms") are coverage data for
        // PIC_BARE gating, not garments: copied into PIC_WEAR they filled every
        // prompt with body-part noise. Only garment-level exposure passes.
        const garmentAt = GARMENT_WORD_RE.exec(f);
        if (!garmentAt || /\b(face|neck|hands?|arms?|forearms?|legs?|shoulders?|chest|stomach|belly|midriff|back|hips|thighs?|feet|breasts?|butt|knees?|calves|ankles?)\b/i.test(f.slice(0, garmentAt.index))) continue;
        // Wetness and nipple arousal are condition, not coverage ("crotch soaked", "nipples hard").
        if (/\b(wet|soaked|damp|dripping|clinging)\b/i.test(f) || (NIPPLE_FRAGMENT_RE.test(f) && /\b(hard|erect|stiff|swollen|leaking)\b/i.test(f))) continue;
        if (nude && /^(fully |completely )?(nude|naked)$/i.test(f)) continue;
        parts.push(f);
    }
    // Held props are live state, not a lock: copied verbatim from this row they
    // stayed in every picture (dinner chopsticks while washing up and greeting
    // a visitor). The pic's pose sentence takes holding from the current beat.
    // Exposure and accessories restated outfit items in other words ("black mouth
    // mask pulled down around neck; black mouth mask around neck"), and pieces
    // repeated their own fragments ("on left wrist, on left wrist"). Drop a
    // fragment already said, and a part whose words all appear in an earlier part.
    const words = s => new Set((s.toLowerCase().match(/[a-z]+/g) || []).filter(w => w.length > 2 && !/^(and|the|her|his|their|with)$/.test(w)));
    const keptParts = [];
    for (const raw of parts) {
        const seenFrag = new Set();
        const part = raw.split(/\s*,\s*/).filter(f => { const k = f.toLowerCase(); if (!k || seenFrag.has(k)) return false; seenFrag.add(k); return true; }).join(', ');
        const w = words(part);
        if (!w.size || keptParts.some(prev => { const pw = words(prev); return [...w].every(x => pw.has(x)); })) continue;
        keptParts.push(part);
    }
    return keptParts.join('; ');
}

// A stored condition goes into a person's pasted line only when it describes that person's own body. A fragment that
// points at someone else ("drool running down his shaft", stored on the woman) put the partner's part and a literary
// word into her line in every picture (Elena bath chat, 2026-11-11).
const OTHER_BODY_FRAGMENT_RE = /\b(?:his|her|hers|him|their)\b|\b(?:shaft|member|manhood|womanhood|length|girth)\b/i;
function ownBodyCondition(condition) {
    return String(compactValue(condition) || '').split(/\s*[,;]\s*/).filter(f => f && !OTHER_BODY_FRAGMENT_RE.test(f)).join('; ');
}
function buildPicBareLine(vir = {}) {
    const bare = getBareRegions(vir);
    const v = virExtract(vir);
    const detail = picFragments([v.anatomy, v.body_hair, ownBodyCondition(v.condition)]).filter(isRegionFragment);
    return gateAnatomyText(detail.join(', '), bare);
}

function buildPicParagraph(name, vir) {
    const p = genderPronoun(vir);
    const P = p === 'they' ? 'They' : p === 'she' ? 'She' : 'He';
    const possessive = p === 'they' ? 'Their' : p === 'she' ? 'Her' : 'His';
    const skin = vir.skin_fur_scales || vir.skin || vir.fur || vir.scales;
    const bare = getBareRegions(vir);
    const anatomy = gateAnatomyText(vir.anatomy || vir.genitals || vir.nsfw_anatomy, bare);
    const condition = gateAnatomyText([
        vir.condition,
        vir.aftermath_marks || (Number(vir.aftermath) > 0 ? `aftermath active (${vir.aftermath} turns)` : ''),
        vir.body_fluids, vir.injuries, vir.dishevelment,
    ], bare);
    const hairNow = compactValue(vir.hair_state || vir.hair_now || vir.hairstyle_now);
    const outfitParts = Array.isArray(vir.outfit || vir.outfit_layers)
        ? (vir.outfit || vir.outfit_layers).map(x => compactPiece(x) || compactValue(x)).filter(Boolean)
        : [compactValue(vir.outfit || vir.outfit_layers)].filter(Boolean);
    const underwearParts = Array.isArray(vir.underwear)
        ? vir.underwear.map(x => compactPiece(x) || compactValue(x)).filter(Boolean)
        : [compactValue(vir.underwear)].filter(Boolean);
    const accParts = Array.isArray(vir.accessories)
        ? vir.accessories.map(x => compactPiece(x) || compactValue(x)).filter(Boolean)
        : [compactValue(vir.accessories)].filter(Boolean);
    const eqParts = Array.isArray(vir.equipment)
        ? vir.equipment.map(x => compactPiece(x) || compactValue(x)).filter(Boolean)
        : [compactValue(vir.equipment)].filter(Boolean);

    const s = [];
    const add = (txt) => { if (txt) s.push(txt.trim().replace(/\.+$/, '') + '.'); };
    const an = (word) => /^[aeiou]/i.test(word) ? 'an' : 'a';

    // Identity
    const picIdentity = buildPicIdentity(name, vir);
    if (picIdentity) add(picIdentity);
    const sp = compactValue(vir.species || vir.species_class);
    if (sp) {
        const bits = splitPackedFacts(sp);
        if (bits.length > 1) {
            add(`${P} is ${an(bits[0])} ${bits[0]}`);
            for (const bit of bits.slice(1)) add(`${P} is ${bit}`);
        } else {
            add(`${P} is ${an(sp)} ${sp}`);
        }
    }
    const sizeClass = compactValue(vir.size_class || vir.size || vir.scale_class);
    if (sizeClass) add(`${P} is a ${sizeClass}`);
    const ethnicity = compactValue(vir.ethnicity || vir.ancestry || vir.heritage);
    if (ethnicity) add(`${P} is ${ethnicity}`);
    const ageVisible = compactValue(vir.age_visible || vir.age_look || vir.apparent_age);
    if (ageVisible) add(`${P} looks ${ageVisible}`);
    else if (vir.age_appearance) add(String(vir.age_appearance).trim().toLowerCase().startsWith('looks ') ? `${P} ${vir.age_appearance}` : `${P} looks ${vir.age_appearance}`);
    const heightVisual = compactValue(vir.height_visual || vir.height_relative);
    if (heightVisual) add(`${P} is ${heightVisual}`);
    else if (vir.height) add(`${P} is ${vir.height} tall`);
    // build separate from body to avoid double-printing
    if (vir.build) add(`${P} has a ${compactValue(vir.build)} build`);
    const bodyDetail = compactValue([vir.body, anatomy]);
    if (bodyDetail) add(`${P} has ${bodyDetail}`);
    // Non-human body material — must come before skin. NL form, no label.
    const mat = compactValue(vir.body_material || vir.composition || vir.material);
    if (mat) add(`${possessive} body is ${mat}`);
    // Hair
    if (vir.hair) {
        const hs = hairNow && hairNow !== 'neat, default' && hairNow !== compactValue(vir.hair)
            ? `${compactValue(vir.hair)}, currently ${hairNow}` : compactValue(vir.hair);
        add(`${P} has ${hs}`);
    }
    if (vir.eyes) add(`${P} has ${compactValue(vir.eyes)} eyes`);
    if (skin) add(`${P} has ${compactValue(skin)}`);

    // NL conversion: no more "Face:", "Marks:", "Pose:" labels — Qwen 0.6B reads labels literally.
    // Empty-equivalents ("none", "n/a") are SKIPPED so the encoder never paints "none" as content.
    const NIL_RE = /^\s*(none|n\/?a|nothing|nil|nada|empty|—|-)\s*$/i;
    const isNil = (v) => !v || NIL_RE.test(String(v).trim());
    const addIfReal = (v, fmt) => { if (!isNil(v)) add(fmt(String(v).trim().replace(/\.+$/, ''))); };

    const ff = compactValue(vir.face_features || vir.face);
    addIfReal(ff, v => `${P} has ${v}`);
    const fh = compactValue(vir.facial_hair || vir.beard);
    addIfReal(fh, v => `${P} has ${v}`);
    const bh = gateAnatomyText(vir.body_hair || vir.pubic_hair, bare);
    addIfReal(bh, v => `${P} has ${v}`);
    const mn = compactValue(vir.makeup_nails || vir.makeup || vir.nails);
    addIfReal(mn, v => `${P} wears ${v}`);
    const bl = compactValue(vir.brow_lash || vir.brows_lashes);
    addIfReal(bl, v => `${P} has ${v}`);
    const lt = compactValue(vir.lips_teeth || vir.lips);
    addIfReal(lt, v => `${P} has ${v}`);
    const hf = compactValue(vir.hands_feet || vir.hands);
    addIfReal(hf, v => `${P} has ${v}`);
    const nh = compactValue(vir.non_human || vir.limb_config);
    addIfReal(nh, v => `${P} has ${v}`);
    const mk = compactValue(vir.marks);
    addIfReal(mk, v => `${P} has ${v}`);

    // Outfit / underwear / accessories / equipment: join pieces with semicolons for boundary
    // preservation while keeping the whole sentence flowing (no "Label:" prefix).
    // Special case: "naked"/"nude" as a piece → render as "is naked" not "wears naked".
    const nakedTokens = /^\s*(naked|nude|fully nude|completely nude)\s*$/i;
    const realOutfit = outfitParts.filter(p => !isNil(p) && !nakedTokens.test(p));
    const isNaked = outfitParts.some(p => nakedTokens.test(p));
    if (isNaked && !realOutfit.length) add(`${P} is naked`);
    else if (isNaked && realOutfit.length) add(`${P} is mostly naked, with ${realOutfit.join('; ')} still on or nearby`);
    else if (realOutfit.length) add(`${P} wears ${realOutfit.join('; ')}`);

    const realUnderwear = underwearParts.filter(p => !isNil(p));
    if (realUnderwear.length) add(`${P} wears ${realUnderwear.join('; ')} as underwear`);

    const realAcc = accParts.filter(p => !isNil(p));
    if (realAcc.length) add(`${P} wears ${realAcc.join('; ')}`);

    const realEq = eqParts.filter(p => !isNil(p));
    if (realEq.length) add(`${P} carries ${realEq.join('; ')}`);

    const holding = compactValue(vir.holding || vir.held_items || vir.in_hands);
    addIfReal(holding, v => `${P} holds ${v}`);

    const exposure = compactValue(vir.exposure || vir.visible || vir.coverage);
    addIfReal(exposure, v => `On ${possessive.toLowerCase()} body, ${v}`);

    // Pose: detect verb-starts ("sitting") → "She is sitting"; otherwise raw → "She <pose>".
    const pose = compactValue(vir.pose || vir.posture || vir.posture_voice);
    if (!isNil(pose)) {
        const poseLower = pose.trim().toLowerCase();
        const verbStart = /^(sitting|standing|kneeling|lying|leaning|walking|running|crouching|squatting|crawling|straddling|riding|bent|bending|laid|laying|seated|perched|on her|on his|on their|hands? |arms? |knees?\b|legs?\b)/;
        add(verbStart.test(poseLower) ? `${P} is ${pose}` : `${P} ${pose}`);
    }

    // Expression: detect verb-starts ("smiling") → "She is smiling"; otherwise → "She has <expr>".
    const expr = compactValue(vir.expression || vir.default_expression);
    if (!isNil(expr)) {
        const exprLower = expr.trim().toLowerCase();
        const verbStart = /^(smiling|frowning|grinning|crying|laughing|smirking|pouting|scowling|glaring|staring|blushing|gasping|moaning|biting|licking)/;
        if (verbStart.test(exprLower)) add(`${P} is ${expr}`);
        else if (exprLower.startsWith('mouth ') || exprLower.startsWith('eyes ') || exprLower.startsWith('lips ') || exprLower.startsWith('brow')) add(`${possessive} ${expr}`);
        else add(`${P} has ${expr}`);
    }

    // Condition: skip "normal" / "fine" / "okay" — those have nothing visual to render.
    const NEUTRAL_COND = /^\s*(normal|fine|okay|ok|good|nothing visible|clear)\s*\.?$/i;
    if (condition && !NEUTRAL_COND.test(condition.trim())) add(`${P} has ${condition}`);

    return s.join(' ');
}

// v6 — token estimation (approximate but deterministic).
// English+JSON ≈ 4 chars/token. Used by enforceBudget() during render.
function estimateTokens(text) {
    return Math.ceil(String(text || '').length / 4);
}

function dropNil(value) {
    if (value === null || value === undefined) return undefined;
    const s = String(value).trim();
    return s && !VIR_NIL_RE.test(s) ? value : undefined;
}

// Pull commonly-aliased fields once; renderers all share the same vir-shape.
// ── Identity hygiene ───────────────────────────────────────────────────────
// Identity rows are copied into every picture, so a state or makeup word
// stored there is painted literally every time: "full berry-stained lips" in
// a close-up became a dark berry smear over the chin, "fluttering lashes"
// and "narrowed eyes" fixed one expression for good. Shape and colour stay;
// motion, mood and lip paint leave (lip paint moves to makeup).
const IDENT_STATE_WORDS = {
    lips_teeth: /\b(?:[a-z]+-stained|stained|painted|rouged|glossy|glossed|wet|moist|parted|pursed|bitten|trembling|pressed|curved|smiling|pouting|quivering)\b/gi,
    brow_lash: /\b(?:fluttering|batting|lowered|raised|knitted|furrowed|drawn together|drawn|lifted|narrowed|arching)\b/gi,
    eyes: /\b(?:narrowed|lowered|wet|glistening|sparkling|shining|half-lidded|heavy-lidded|wide|widened|teary|red-rimmed|smouldering|smoldering)\b/gi,
    face_features: /\b(?:flushed|blushing|blush|pale with|tear-streaked|sweaty)\b/gi,
    skin: /\b(?:(?:with|and)\s+)?(?:a\s+)?(?:visible\s+)?(?:sweat\w*|sheen|glisten\w*|flushed(?:\s+pink)?(?:\s+(?:neck|cheeks|chest|face))?|blushing|damp|wet|dewy|oiled|glossy|goosebumps|marked|bruised|tear-streaked|sticky)\b/gi,
};
const LIP_PAINT_RE = /\b(berry|wine|plum|cherry|crimson|red|scarlet|dark red|pink|rose|coral|nude)-?(?:stained|painted|rouged|tinted)\b/i;
function cleanIdentityField(key, value) {
    const re = IDENT_STATE_WORDS[key];
    const text = String(value || '');
    if (!re || !text) return { value, makeup: '' };
    let makeup = '';
    if (key === 'lips_teeth') {
        const m = text.match(LIP_PAINT_RE);
        if (m) makeup = /pink|rose|coral|nude/i.test(m[1]) ? `${m[1].toLowerCase()} lipstick` : 'dark red lipstick';
    }
    const cleaned = text.replace(re, '').replace(/\s{2,}/g, ' ').replace(/\s+,/g, ',').replace(/,\s*,/g, ',').replace(/^[\s,]+|[\s,]+$/g, '').trim()
        // a fragment left as a bare noun ("lashes") says nothing; drop it
        .split(/\s*,\s*/).filter(f => f && !/^(?:lashes|eyes|lips|brows|teeth)$/i.test(f)).join(', ');
    return { value: cleaned === text ? value : cleaned, makeup };
}
function addLipMakeup(makeup, lipstick) {
    if (!lipstick) return makeup;
    const cur = String(makeup || '');
    if (/\blip(?:stick|s| gloss| stain| tint)\b/i.test(cur)) return makeup;
    return cur ? `${cur}, ${lipstick}` : lipstick;
}

function virExtract(vir = {}) {
    return {
        species: vir.species || vir.species_class,
        source: canonicalSourceName(vir),
        // Identity locks. gender drives the pic head-line counts (1girl/2boys)
        // and ethnicity anchors facial structure; without them the image model
        // re-guesses both on every pic and the face drifts.
        gender: dropNil(vir.gender || vir.sex),
        ethnicity: dropNil(vir.ethnicity || vir.ancestry || vir.heritage),
        age: vir.age_appearance,
        // Camera-safe age band. age_appearance stays numeric for story
        // bookkeeping and never reaches a prompt; this one does.
        age_visible: dropNil(vir.age_visible || vir.age_look || vir.apparent_age),
        // Absolute size band ("small goblin", "tall elf"). Without it a goblin
        // and an elf render the same size: "short and stocky build" alone gives
        // the encoder nothing to scale against.
        size_class: dropNil(vir.size_class || vir.size || vir.scale_class),
        // Body plan, which is what separates a goblin from a short human.
        proportions: dropNil(vir.proportions || vir.body_plan || vir.build_detail),
        height: vir.height,
        // Relative phrasing ("a head shorter than Etwin"); numeric height is a
        // dead token to the encoder, so two-person shots need this instead.
        height_visual: dropNil(vir.height_visual || vir.height_relative),
        facial_hair: dropNil(vir.facial_hair || vir.beard),
        body_hair: dropNil(vir.body_hair || vir.pubic_hair),
        makeup_nails: dropNil(addLipMakeup(vir.makeup_nails || vir.makeup || vir.nails, cleanIdentityField('lips_teeth', vir.lips_teeth || vir.lips).makeup)),
        build: vir.build,
        body_material: vir.body_material || vir.composition || vir.material,
        hair: vir.hair,
        hair_state: vir.hair_state || vir.hair_now || vir.hairstyle_now,
        eyes: cleanIdentityField('eyes', vir.eyes).value,
        face: cleanIdentityField('face_features', vir.face_features || vir.face).value,
        brow_lash: cleanIdentityField('brow_lash', vir.brow_lash || vir.brows_lashes).value,
        lips_teeth: cleanIdentityField('lips_teeth', vir.lips_teeth || vir.lips).value,
        skin: cleanIdentityField('skin', vir.skin_fur_scales || vir.skin || vir.fur || vir.scales).value,
        body: vir.body,
        anatomy: vir.anatomy || vir.genitals || vir.nsfw_anatomy,
        hands_feet: vir.hands_feet || vir.hands,
        non_human: vir.non_human || vir.limb_config,
        marks: vir.marks,
        outfit: vir.outfit || vir.outfit_layers,
        underwear: vir.underwear,
        accessories: vir.accessories,
        equipment: vir.equipment,
        holding: vir.holding || vir.held_items || vir.in_hands,
        // What a camera sees bare or showing right now ("left breast bare;
        // panties visible under skirt"). Clothing pieces carry their own state;
        // this is the explicit summary a pic's WEAR slot closes on.
        exposure: dropNil(vir.exposure || vir.visible || vir.coverage),
        // Pieces taken off and where they lie. Kept so they can come back on.
        removed: vir.removed,
        pose: vir.pose || vir.posture || vir.posture_voice,
        expression: vir.expression || vir.default_expression,
        condition: compactValue([
            vir.condition,
            vir.aftermath_marks || (Number(vir.aftermath) > 0 ? `aftermath active (${vir.aftermath} turns)` : ''),
            vir.body_fluids,
            vir.injuries,
            vir.dishevelment,
        ]),
        location: vir.location_context || vir.location,
        dialogue_color: vir.voice_lock?.dialogue_color,
        // Prose-facing rows: how the character talks and what they feel.
        voice: dropNil(vir.voice || vir.voice_style || vir.speech_style || vir.speech),
        pace: dropNil(vir.pace || vir.pacing),
        step: dropNil(vir.step),
        mood: dropNil(vir.mood || vir.feeling || vir.emotion),
        bonds: vir.bonds,
    };
}

function joinList(arr, sep = '; ') {
    if (!Array.isArray(arr)) return arr ? String(arr) : '';
    return arr.filter(Boolean).map(String).join(sep);
}

// ── COMPACT renderer (≤128 tok target) ─────────────────────────────────────
// One short paragraph, prose+semicolons. Identity-load-bearing fields only.
function renderCompact(name, vir = {}) {
    const v = virExtract(vir);
    const identity = [
        v.species,
        // gender, ethnicity and size ride even the smallest template: they set
        // the pic counts, the face and the scale, and a fallback render must
        // not lose them.
        v.gender,
        v.ethnicity,
        v.size_class,
        v.age_visible || (v.age && `age ${String(v.age).replace(/[a-z]+$/i, '').trim() || v.age}`),
        v.build,
        v.hair,
        v.eyes && `${v.eyes} eyes`,
        v.skin && `${v.skin} skin`,
    ].filter(Boolean).join(', ');
    const nonHumanShort = v.non_human ? compactValue(v.non_human) : '';
    const outfitShort = joinList(v.outfit, ', ');
    const stateBits = [v.pose, v.expression].filter(Boolean).join(', ');
    // Anatomy and live condition (arousal, marks) survive even the floor
    // template; otherwise an overflowing card silently re-rolls them.
    const anatomyShort = v.anatomy ? compactValue(v.anatomy) : '';
    const conditionShort = v.condition ? compactValue(v.condition) : '';
    const parts = [`[VIR: ${name}]`];
    if (v.source && !isOriginalSource(v.source)) parts.push(`from ${v.source}`);
    if (identity) parts.push(`${identity}.`);
    if (anatomyShort) parts.push(`Anatomy: ${anatomyShort}.`);
    if (nonHumanShort) parts.push(`${nonHumanShort}.`);
    if (outfitShort) parts.push(`Outfit: ${outfitShort}.`);
    if (stateBits) parts.push(`${stateBits}.`);
    if (conditionShort) parts.push(`Condition: ${conditionShort}.`);
    return parts.join(' ');
}

// ── STANDARD renderer (≤192 tok target) ────────────────────────────────────
// Two paragraphs: Identity (anchor facts) + State (current scene).
function renderStandard(name, vir = {}) {
    const v = virExtract(vir);
    const out = [];
    out.push(`[VIR: ${name}]`);
    // Same ready-to-copy rows as the Detailed card: an overflow fallback must
    // not make the pic re-assemble the look by hand.
    out.push(...buildPicNoteRows(name, vir));
    out.push(`PIC_LOOK: ${buildPicLookLine(name, vir)}`);
    const wearLine = buildPicWearLine(vir);
    if (wearLine) out.push(`PIC_WEAR: ${wearLine}`);
    const bareLine = buildPicBareLine(vir);
    if (bareLine) out.push(`PIC_BARE: ${bareLine}`);
    const scaleLine = buildPicScaleLine(vir);
    if (scaleLine) out.push(`PIC_SCALE: ${scaleLine}`);
    if (v.source) out.push(`Source: ${v.source}.`);
    const idBits = [
        v.species,
        v.gender,
        v.ethnicity,
        v.size_class,
        // age_visible is the camera-safe band; fall back to the numeric
        // age_appearance only when it is absent, never print both.
        v.age_visible || (v.age && `age ${String(v.age).replace(/[a-z]+$/i, '').trim() || v.age}`),
        v.height,
        v.build,
    ].filter(Boolean).join(', ');
    const identitySentence = [
        idBits,
        v.height_visual && `height: ${v.height_visual}`,
        v.proportions && `proportions: ${compactValue(v.proportions)}`,
        v.hair && `hair: ${v.hair}`,
        v.eyes && `eyes: ${v.eyes}`,
        v.skin && `skin: ${v.skin}`,
        v.face && `face: ${compactValue(v.face)}`,
        v.facial_hair && `facial hair: ${compactValue(v.facial_hair)}`,
        v.body && `body: ${compactValue(v.body)}`,
        // Adult anatomy is a lock like the face: a Detailed card that overflows
        // its budget falls back here, and must not lose it.
        v.anatomy && `anatomy: ${compactValue(v.anatomy)}`,
        v.body_hair && `body hair: ${compactValue(v.body_hair)}`,
        v.non_human && `${compactValue(v.non_human)}`,
        v.marks && `marks: ${compactValue(v.marks)}`,
    ].filter(Boolean).join('; ');
    if (identitySentence) out.push(`Identity: ${identitySentence}.`);

    const outfitText = joinList(v.outfit, '; ');
    // Every accessory: this used to keep only the first two, so a fallback
    // render silently dropped the rest and the pics reinvented them.
    const accessoryText = joinList(v.accessories, '; ');
    const stateBits = [
        outfitText && `outfit: ${outfitText}`,
        v.underwear && Array.isArray(v.underwear) && v.underwear.length && `underwear: ${joinList(v.underwear, '; ')}`,
        accessoryText && `accessories: ${accessoryText}`,
        v.exposure && `exposure: ${compactValue(v.exposure)}`,
        v.removed && joinList(v.removed, '; ') && `removed: ${joinList(v.removed, '; ')}`,
        v.holding && `holding: ${compactValue(v.holding)}`,
        v.makeup_nails && `makeup/nails: ${compactValue(v.makeup_nails)}`,
        v.pose && `pose: ${v.pose}`,
        v.expression && `expression: ${v.expression}`,
        v.condition && `condition: ${v.condition}`,
    ].filter(Boolean).join('; ');
    if (stateBits) out.push(`State: ${stateBits}.`);

    if (v.location) out.push(`Location: ${v.location}.`);
    if (v.dialogue_color) out.push(`Dialogue colour: ${v.dialogue_color}.`);
    return out.join('\n');
}

// ── DETAILED renderer (≤256 tok target) ────────────────────────────────────
// Full locked card. Every populated field present, compressed phrasing,
// empty fields omitted entirely (no blank label rows).
// The player's own card must never put their body into a shot from their
// eyes: "Photographed from Etwin's eye height ... Etwin sits, crotch bare"
// made Krea2 switch to an outside camera and draw a stranger in his chair.
function isPlayerName(name) {
    try {
        const player = getContext()?.name1;
        if (!player || !name) return false;
        return canonicalizeName(player).canonical.toLowerCase() === canonicalizeName(name).canonical.toLowerCase();
    } catch {
        return false;
    }
}

// Rows that steer how a card is used, rather than what a person looks like.
// The card parser ignores both keys.
function buildPicNoteRows(name, vir = {}) {
    const v = virExtract(vir);
    const rows = [];
    if (isPlayerName(name)) {
        // A non-human player's pov "hands" rendered as human hands in sleeves.
        const limb = v.non_human || /\b(pokemon|pokémon|beast|animal|creature|monster|dragon|wolf|fox|cat|dog)\b/i.test(String(v.species || ''))
            ? `${name}'s own ${compactValue(v.hands_feet) || 'paw'} in their real non-human form`
            : `${name}'s hands`;
        rows.push(`PIC_ROLE: player. In a shot from ${name}'s eyes ${name} is the camera: write none of these rows and no body, clothing, exposure or arousal for ${name}; at most ${limb} entering from the bottom edge when touching something in frame. Use these rows in third-person shots, which show ${name}'s true form.`);
    }
    // A thin card never asks for its look, so the encoder invented a new face
    // every image. Ask for one stored look instead.
    const genericCreature = /^(pokemon|pokémon|creature|monster|animal|beast)$/i.test(String(compactValue(v.species) || '').trim());
    if (lacksLook(v) || genericCreature) {
        // Weak models ignored a sentence asking for these fields for turns on
        // end; a fill-in entry gets copied and completed.
        const species = compactValue(v.species);
        rows.push(`LOOK_NEEDED: ${name} has no look yet, so pictures cannot draw ${name}. Put this entry in the "characters" list of THIS reply's VIR, replacing every <...> with the persona or card's own appearance words (copy them, do not invent)${species ? ` (keep ${name} a ${species}; a real species name keeps every picture the same design)` : ''}: {"name":"${name}","action":"create","full_name":"<full canon or card name>","source":"<the show, game, book or film the character is from, as an image model knows it (Demon Slayer, Arknights, Genshin Impact), or exactly original character>","species":"${species && !/^(pokemon|pokémon|creature|monster|animal)$/i.test(species) ? species : '<exact species name; for a canon creature its real name, like Lucario or Umbreon>'}","gender":"<female or male>","ethnicity":"<origin, like Japanese or Nordic; omit for a creature>","age_visible":"<adult woman in her twenties / adult man in his forties>","skin":"<skin or fur colour and pattern>","hair":"<colour, length, texture, style, or fur on head>","eyes":"<shape and colour> eyes","face_features":"<face shape, cheekbones, nose, jaw, or muzzle shape and ears>","marks":"<freckles, moles, scars with their place, or omit>","build":"<build and size>","body":"<chest, belly, hips, tail, legs>","hands_feet":"<hands, or paws and claws>","outfit":"<clothes, or nothing for a bare creature>"${isPlayerName(name) ? '' : `,"voice":"${VOICE_FILL}","mood":"<feeling right now>","bonds":{"<other person>":"<what ${name} feels about them and why>"},"pace":"<fast burn / slow burn / glacial / never: what moves them toward the player and what stalls them, from the card>","step":<0-6>`}}. Use exactly these same words for ${name} in this reply's pictures.`);
    } else if (!v.source && !isPlayerName(name)) {
        // The image models draw a canon design only when the full name and the
        // work it comes from head every identity sentence; a card never stores
        // them unless asked with a fill-in.
        rows.push(`SOURCE_NEEDED: ${name} has no source stored. Put this entry in the "characters" list of THIS reply's VIR: {"name":"${name}","action":"update","full_name":"<full canon or card name, never a nickname>","source":"<the show, game, book or film ${name} is from, as an image model knows it (Demon Slayer, Arknights, Genshin Impact), or exactly original character>"}. Pictures then start every identity sentence with "[full name] from [source] is".`);
    }
    return rows;
}

// ── PERSON rows (voice, mood, bonds) ───────────────────────────────────────
// Prose-facing facts kept apart from the picture rows so a <pic> never copies
// them. Without a stored voice every NPC drifted to one articulate register;
// without stored feelings a fight was forgotten by the next reply.
// 6.18.0: the user's target is a talking style by card type, strong ("Haaah?! Nah nah nah, that's SO not fair!!", not book
// English). The voice is stored as four labelled parts; the sample is two lines written with the marks on the page.
const VOICE_FILL = 'type: <the kind of talker the card\'s personality words make them, played up, never mild: cheeky flirty college girl / teasing touch-starved mother / proud tsundere / shy stammering housewife / rough street guy>; words: \'<their sound word>\', \'<their name for the player>\', \'<their slang>\', \'<their slang>\'; marks: <three or more ways their lines look on the page: stretched words, !!, ?!, stutter, CAPS, trailing ..., and ~ only on an anime card>; sample: \'<a happy line, played up in that style>\' / \'<an upset line, played up in that style>\'';
// 6.18.0: deep in a long chat the rule text and the VOICE row were not enough (the model copies its own book-English
// replies); a per-person order with that person's own words and marks is what it follows.
function buildTalkLine(name, voice) {
    const t = String(voice || '');
    const part = key => { const m = t.match(new RegExp(`\\b${key}\\s*:\\s*([^;]+)`, 'i')); return m ? m[1].trim() : ''; };
    const words = part('words');
    const marks = part('marks');
    if (!words && !marks) return `TALK: every line ${name} speaks in THIS reply is written like the VOICE sample, the feeling said out loud; a plain book sentence from ${name} is wrong.`;
    // First replay: with "words OR marks" the model dropped one pet word into a book sentence. The marks are the demand.
    return `TALK: every line ${name} speaks in THIS reply shows ${marks ? `one of ${name}'s marks on the page (${marks})` : 'a mark on the page'}${words ? `, often with one of ${name}'s words (${words})` : ''}; the feeling is said out loud, in one or two short sentences, like the sample. A pet word on a plain book sentence is wrong.`;
}
function lacksLook(v) {
    return !v.skin && !v.hair && !v.build && !v.face;
}
// bonds arrive as {"Etwin":"..."}, as "Etwin = ...; Joseph = ..." or as a list
// of {name, feeling}; all become name -> text pairs.
function bondEntries(bonds) {
    const out = [];
    const push = (who, feel) => {
        const w = String(who || '').trim(); const f = String(feel || '').trim();
        if (!w || !f || VIR_NIL_RE.test(f) || /<[^<>]{2,}>/.test(w) || /<[^<>]{2,}>/.test(f)) return;
        out.push([w, f]);
    };
    if (!bonds) return out;
    if (typeof bonds === 'string') {
        for (const part of bonds.split(/\s*;\s*/)) { const m = part.match(/^([^=:]+?)\s*[=:]\s*(.+)$/); if (m) push(m[1], m[2]); }
    } else if (Array.isArray(bonds)) {
        for (const b of bonds) {
            if (!b) continue;
            if (typeof b === 'string') { const m = b.match(/^([^=:]+?)\s*[=:]\s*(.+)$/); if (m) push(m[1], m[2]); continue; }
            if (b.name || b.who) push(b.name || b.who, b.feeling || b.feels || b.bond || b.text);
            else for (const [k, v] of Object.entries(b)) push(k, v);
        }
    } else if (typeof bonds === 'object') {
        for (const [k, v] of Object.entries(bonds)) push(k, typeof v === 'object' && v ? (v.feeling || v.feels || v.text || compactValue(Object.values(v))) : v);
    }
    return out;
}
// The rule in the preset was ignored by weak models; the card row that names
// the stage and the single allowed next move is what they copy.
const STEP_NAMES = ['strangers', 'warmth', 'lingering touch', 'private admission', 'kiss', 'hands under clothes', 'sex'];
function buildStepLine(step, pace) {
    const n = Math.max(0, Math.min(6, parseInt(String(step), 10) || 0));
    const p = String(pace || '').toLowerCase();
    const kind = /\bnever\b/.test(p) ? 'never' : /glacial/.test(p) ? 'glacial' : /fast/.test(p) ? 'fast' : 'slow';
    const nm = i => `${i} (${STEP_NAMES[i]})`;
    const here = `${n} of 6 (${STEP_NAMES[n]})`;
    if (n >= 6) return `${here}.`;
    if (kind === 'never') return `${here}; stays there: any move past it is stopped in this reply and pushes them further away.${STEP_TAIL}`;
    if (kind === 'glacial') return `${here}; next ${nm(n + 1)} only after days of trust; anything past ${STEP_NAMES[n]} is stopped in this reply.${STEP_TAIL}`;
    if (kind === 'fast') return `${here}; may reach ${nm(Math.min(6, n + 2))} this scene after the player's move; past that is stopped.${STEP_TAIL}`;
    return `${here}; at most ${nm(n + 1)} this scene, after the player's move and a reason true to the card; a ${STEP_NAMES[Math.min(6, n + 2)]} or more is stopped in this reply (a step back, hands on his chest, a reason), even when the player starts it.${STEP_TAIL}`;
}
// 6.17.0: the ladder was read as a ban on feelings too ("a private admission or more is stopped"): an NPC at step 1
// stayed cold and dry for a whole scene. The ladder paces touch, never what a person feels or says about it.
const STEP_TAIL = ' STEP paces touch and sex only: anger, tears, fear, joy and hard truths are never stopped.';
// 6.17.0: a voice without a sample line gave "printed" dialogue (stored: "clipped and cold, never swears" for a card
// whose example lines shout and stammer). A sample is "sample: '...'" or any quoted run of 18+ characters.
function voiceHasSample(voice) {
    const t = String(voice || '');
    return /\bsample\s*:/i.test(t) || /['"‘“][^'"’”]{18,}['"’”]/.test(t);
}
// 6.18.0: a voice has a talking style when it carries the "type:" or "marks:" label, or when its sample itself shows
// marks (~, !!, ?!, a stutter, a CAPS word, a stretched word). "Seriously? You're gonna stand there?" has none.
function voiceHasStyle(voice) {
    const t = String(voice || '');
    if (!voiceHasSample(t)) return false;
    return /\b(?:marks|type)\s*:/i.test(t) || /~|!!|\?!|!\?|\b([A-Za-z])-\1|\b[A-Z]{3,}\b|([A-Za-z])\2{2,}/.test(t);
}
function buildPersonRows(name, vir = {}, trim = false) {
    // The human writes the player's lines and feelings (rp_core rule 2).
    if (isPlayerName(name)) return [];
    const v = virExtract(vir);
    const cut = (s, n) => { const t = String(s); return trim && t.length > n ? t.slice(0, n).replace(/\s+\S*$/, '') : t; };
    const rows = ['# PERSON'];
    if (v.voice) {
        rows.push(`VOICE: ${cut(compactValue(v.voice), 400)}`);
        // 6.17.0 / 6.18.0: a voice row without a talking style asks for the upgrade (the lock lets that one rewrite through).
        if (!voiceHasStyle(v.voice)) rows.push(`VOICE_NEEDED: ${name}'s stored voice has no talking style, so ${name}'s lines read like a book. In THIS reply's VIR send {"name":"${name}","action":"update","voice":"${VOICE_FILL}"}, from the card's own spoken lines and ${name}'s type, and write ${name}'s lines in THIS reply in that style already.`);
        else rows.push(buildTalkLine(name, compactValue(v.voice)));
    }
    // LOOK_NEEDED (pic section) already asks for voice and bonds on a new
    // character; only a card with a look but no voice gets its own ask.
    else if (!lacksLook(v)) rows.push(`VOICE_NEEDED: ${name} has no voice yet, so every line sounds the same. In THIS reply's VIR send {"name":"${name}","action":"update","voice":"${VOICE_FILL}","mood":"<feeling right now>","bonds":{"<other person>":"<what ${name} feels about them and why, and what has happened between them>"},"pace":"<fast burn / slow burn / glacial / never: what moves them toward the player and what stalls them, from the card>","step":<0-6>}, built from the card's speech and personality notes and the story so far.`);
    // How fast this person moves toward the player and where they stand now.
    if (v.pace) rows.push(`PACE: ${cut(compactValue(v.pace), 200)}`);
    if (v.step !== undefined && v.step !== '') rows.push(`STEP: ${buildStepLine(v.step, v.pace)}`);
    if (v.mood) rows.push(`MOOD: ${cut(compactValue(v.mood), 140)}`);
    for (const [who, feel] of bondEntries(v.bonds).slice(0, trim ? 4 : 8)) rows.push(`BOND ${who}: ${cut(feel, 180)}`);
    return rows;
}

function renderDetailed(name, vir = {}, opts = {}) {
    const v = virExtract(vir);
    const trim = Boolean(opts.trim);
    const anima = wantsShortLook();
    const picTag = anima ? buildPicTagLine(name, vir) : '';
    const rows = [
        `[LOCKED VISUAL CARD: ${name}]`,
        // Pic rows first: finished text a <pic> copies verbatim. Derived from
        // the rows below on every render; the card parser ignores them.
        '# PIC',
        ...buildPicNoteRows(name, vir),
        `PIC_LOOK: ${buildPicLookLine(name, vir)}`,
        // The short line serves the Anima preset's small encoder; under the
        // Krea2 profile it would only repeat PIC_LOOK. PIC_TAG is the canon
        // tag the Anima tag clause copies after the counts.
        anima && `PIC_LOOK_SHORT: ${buildPicLookShortLine(name, vir)}`,
        anima && picTag && `PIC_TAG: ${picTag}`,
        `PIC_WEAR: ${buildPicWearLine(vir)}`,
        `PIC_BARE: ${buildPicBareLine(vir)}`,
        `PIC_SCALE: ${buildPicScaleLine(vir)}`,
        '# IDENTITY',
        `PIC_IDENTITY: ${buildPicIdentity(name, vir)}`,
        // gender stays out of this row: it has its own GENDER row, and the
        // IDENTITY parser files unknown parts under build, so repeating it
        // here made "female" pile up in build on every round-trip.
        `IDENTITY: ${compactValue([v.species, v.source, v.age, v.height, v.build])}`,
        // A model-supplied booru tag persists here under both profiles; PIC_TAG
        // (Anima only) is what the pictures copy.
        dropNil(vir.canon_tag) && `CANON_TAG: ${String(vir.canon_tag).trim().toLowerCase()}`,
        // Copied verbatim into every pic's LOOK slot; these are the locks.
        v.gender && `GENDER: ${compactValue(v.gender)}`,
        v.ethnicity && `ETHNICITY: ${compactValue(v.ethnicity)}`,
        v.age_visible && `AGE_VISIBLE: ${compactValue(v.age_visible)}`,
        v.size_class && `SIZE_CLASS: ${compactValue(v.size_class)}`,
        v.height_visual && `HEIGHT_VISUAL: ${compactValue(v.height_visual)}`,
        v.proportions && `PROPORTIONS: ${compactValue(v.proportions)}`,
        v.body_material && `BODY_MATERIAL: ${compactValue(v.body_material)}`,
        v.hair && `HAIR: ${compactValue(v.hair)}`,
        v.eyes && `EYES: ${compactValue(v.eyes)}`,
        v.face && `FACE_FEATURES: ${compactValue(v.face)}`,
        v.facial_hair && `FACIAL_HAIR: ${compactValue(v.facial_hair)}`,
        v.brow_lash && `BROW_LASH: ${compactValue(v.brow_lash)}`,
        v.lips_teeth && `LIPS_TEETH: ${compactValue(v.lips_teeth)}`,
        v.skin && `SKIN/FUR/SCALES: ${compactValue(v.skin)}`,
        // Separate rows so the card parser round-trips anatomy into its own
        // field; a merged row folded it into body and later anatomy updates
        // stacked contradicting size words beside the old ones.
        v.body && `BODY: ${compactValue(v.body)}`,
        v.anatomy && `ANATOMY: ${compactValue(v.anatomy)}`,
        v.body_hair && `BODY_HAIR: ${compactValue(v.body_hair)}`,
        v.hands_feet && `HANDS_FEET: ${compactValue(v.hands_feet)}`,
        v.non_human && `NON-HUMAN: ${compactValue(v.non_human)}`,
        v.marks && `MARKS: ${compactValue(v.marks)}`,
        // Declared identity changes (magic, injury, haircut, human correction):
        // the new look is canon from this date on.
        ...(Array.isArray(vir.changes) ? vir.changes.slice(-3).map(c => `CHANGED: ${c}`) : []),
        ...buildPersonRows(name, vir, trim),
        '# STATE',
        v.makeup_nails && `MAKEUP_NAILS: ${compactValue(v.makeup_nails)}`,
        !trim && v.hair_state && `HAIR_NOW: ${compactValue(v.hair_state)}`,
        ...compactList('OUTFIT ', v.outfit),
        ...compactList('UNDERWEAR ', v.underwear),
        ...compactList('ACCESSORY ', trim ? [].concat(v.accessories || []).slice(0, 6) : v.accessories),
        ...(trim ? [] : compactList('EQUIPMENT ', v.equipment)),
        v.exposure && `EXPOSURE: ${compactValue(v.exposure)}`,
        ...(trim ? [] : compactList('REMOVED ', v.removed)),
        v.holding && `HOLDING: ${compactValue(v.holding)}`,
        v.pose && `POSE: ${compactValue(v.pose)}`,
        v.expression && `EXPRESSION: ${compactValue(v.expression)}`,
        v.condition && `CONDITION: ${trim ? String(v.condition).slice(0, 160) : v.condition}`,
        !trim && v.location && `LOCATION_CONTEXT: ${compactValue(v.location)}`,
        v.dialogue_color && `DIALOGUE_COLOR: ${v.dialogue_color}`,
        `[/LOCKED VISUAL CARD]`,
    ].filter(line => {
        if (!line) return false;
        if (line.startsWith('#')) return true;
        if (typeof line === 'string' && (line.endsWith(': ') || line.endsWith(':'))) return false;
        return true;
    });
    return rows.join('\n');
}

// ── Budget enforcement ─────────────────────────────────────────────────────
// If the rendered text exceeds the template's hard cap, drop fields in this
// order (least → most essential). Used as a safety net only; templates aim
// well under cap so this rarely fires.
// gender, ethnicity and age_visible are absent from every list on purpose:
// they are the locks the pic head-line counts and face depend on, so they are
// never eligible to be dropped.
const FIELD_DROP_ORDER = {
    Detailed: ['makeup_nails', 'body_material', 'body_hair', 'brow_lash', 'lips_teeth', 'hands_feet', 'height_visual', 'facial_hair', 'marks_extra', 'accessories_extra', 'equipment_extra'],
    Standard: ['face', 'non_human_detail', 'marks', 'accessories_extra', 'underwear'],
    Compact:  ['non_human_short', 'skin', 'outfit_short'],
};
function enforceBudget(text, maxTokens, template, vir, name) {
    if (estimateTokens(text) <= maxTokens) return text;
    // Best-effort retry: progressively render with lower templates if over cap.
    if (template === 'Detailed') {
        // A Standard fallback is parsed back by parseInlineVirLines, which drops
        // full_name, folds ethnicity/age into build and loses makeup/exposure:
        // one oversized card corrupted the identity lock for good. Trim the
        // live-state rows instead and accept a small overflow.
        const trimmed = renderDetailed(name, vir, { trim: true });
        if (estimateTokens(trimmed) <= maxTokens) return trimmed;
        return trimmed;
    }
    if (template === 'Standard') {
        const compactText = renderCompact(name, vir);
        if (estimateTokens(compactText) <= maxTokens) return compactText;
        return compactText;
    }
    return text; // Compact already at floor; let it overflow rather than corrupt
}

// ── Dispatcher ─────────────────────────────────────────────────────────────
function renderEntry(name, vir, templateName) {
    const tplName = templateName || getEffectiveTemplate();
    const mode = resolveTemplateMode(tplName);
    const label = mode.label;
    let text;
    switch (label) {
        case 'Compact':  text = renderCompact(name, vir); break;
        case 'Standard': text = renderStandard(name, vir); break;
        default:         text = renderDetailed(name, vir); break;
    }
    return enforceBudget(text, mode.budgetTokens, label, vir, name);
}

function characterContent(name, payload = {}, templateName) {
    const vir = payload.vir || payload;
    const picIdentity = buildPicIdentity(name, vir);
    // v6 — render via per-template dispatcher (Compact / Standard / Detailed).
    // Falls back to settings().templateMode when not specified, matching
    // the rest of the codebase. The dispatcher enforces the per-template
    // token cap (128 / 192 / 256) so the rendered entry never exceeds
    // budget.
    // Cards sit in plain context, so their body wording leaked into the prose
    // of every reply. Say what they are for.
    // The canonical line only earns its tokens for a canon character, where
    // "Albedo from Overlord" carries the likeness; originals already have the
    // name in PIC_LOOK.
    const source = canonicalSourceName(vir);
    const canonicalLine = source && !isOriginalSource(source) ? `Canonical name+source for image prompts: ${picIdentity || name}\n` : '';
    return `[ACTIVE VIR: ${name}]
PIC rows are copied into pictures; prose uses the facts, not the wording.
${canonicalLine}${renderEntry(name, vir, templateName)}
[/ACTIVE VIR]`;
}

function normalizeLegacyPicCopy(entry) {
    if (!entry?.content || !/\[PIC COPY:/i.test(String(entry.content))) return false;
    const name = characterEntryName(entry);
    if (!name) return false;
    const vir = entryVir(entry);
    entry.content = characterContent(name, { vir });
    stampEntryVir(entry, vir);      // 6.16.0: without the stamp the next read parsed the text and lost hidden fields
    return true;
}

// Re-render every Detailed card from its stored fields so the PIC rows match
// the active image profile. No AI call: this is the same parse -> render
// round trip applyDelta performs on every packet. Idempotent (string compare),
// so it is safe on every world load. Returns the number of entries rewritten.
function normalizeProfileRows(data) {
    let count = 0;
    if (resolveTemplateMode(getEffectiveTemplate()).label !== 'Detailed') return 0;
    const cap = resolveTemplateMode('Detailed').budgetTokens;
    for (const [, entry] of characterEntries(data)) {
        if (!entry?.content || entryRenderShape(entry.content) !== 'Detailed') continue;
        const name = characterEntryName(entry);
        if (!name) continue;
        const vir = entryVir(entry);
        if (!vir || !Object.keys(vir).length) continue;
        const next = characterContent(name, { vir });
        if (next === entry.content) continue;
        if (estimateTokens(renderDetailed(name, vir)) > cap) {
            warn(`profile re-render: "${name}" is over the ${cap}-token card cap and was trimmed (live-state rows dropped)`);
        }
        entry.content = next;
        stampEntryVir(entry, vir);  // 6.16.0: keeps hidden fields (outfit_date) across a profile re-render
        count++;
    }
    return count;
}

// Profile switch: rewrite the current chat's cards now. Other worlds are
// normalised by ensureWorldLoaded when their chat is opened.
async function rerenderCurrentWorldForProfile() {
    if (isVirDisabledForChat()) return 0;
    const worldName = currentWorldName();
    if (!worldName) return 0;
    const data = await loadWorldInfo(worldName);
    if (!data) return 0;
    const count = normalizeProfileRows(data);
    const blockChanged = rebuildPicBlockEntry(data);
    if (count || blockChanged) {
        await saveWorldInfo(worldName, data, true);
        await updateWorldInfoList();
    }
    if (typeof toastr !== 'undefined') {
        toastr.info(`${profileLabel(getProfile())} profile: ${count} card${count === 1 ? '' : 's'} re-rendered in this chat.`, 'FF4 VIR');
    }
    return count;
}

// Template switch without an AI call. A Detailed card holds every field, so
// it renders into any template; a Standard or Compact card parsed back has
// lost fields, so a richer target keeps its badge and needs the AI refresh.
const SHAPE_RANK = { Compact: 0, Standard: 1, Detailed: 2 };
function canRerenderLocally(content, targetLabel) {
    const shape = entryRenderShape(content);
    return shape !== 'Unknown' && SHAPE_RANK[shape] >= SHAPE_RANK[targetLabel];
}
function rerenderCardsForTemplate(data, templateName) {
    const target = resolveTemplateMode(templateName).label;
    let count = 0, lossy = 0;
    for (const [, entry] of characterEntries(data)) {
        const shape = entryRenderShape(entry?.content || '');
        if (shape === 'Unknown' || shape === target) continue;
        if (!canRerenderLocally(entry.content, target)) { lossy++; continue; }
        const name = characterEntryName(entry);
        if (!name) continue;
        const vir = entryVir(entry);
        if (!vir || !Object.keys(vir).length) continue;
        const next = characterContent(name, { vir }, target);
        if (next !== entry.content) { entry.content = next; stampEntryVir(entry, vir); count++; }
    }
    return { count, lossy, target };
}
async function rerenderCurrentWorldForTemplate(notify = true) {
    const none = { count: 0, lossy: 0, target: getEffectiveTemplate() };
    if (isVirDisabledForChat()) return none;
    const worldName = currentWorldName();
    if (!worldName) return none;
    const data = await loadWorldInfo(worldName);
    if (!data) return none;
    const r = rerenderCardsForTemplate(data, getEffectiveTemplate());
    if (r.count) {
        await saveWorldInfo(worldName, data, true);
        await updateWorldInfoList();
    }
    if (notify && typeof toastr !== 'undefined' && (r.count || r.lossy)) {
        toastr.info(`${r.target}: ${r.count} card${r.count === 1 ? '' : 's'} re-rendered from stored fields${r.lossy ? `; ${r.lossy} need the AI 🔄 (stored card has fewer fields)` : ''}.`, 'FF4 VIR');
    }
    return r;
}

function parseActiveVir(content) {
    const m = String(content || '').match(/\[ACTIVE VIR:[^\]]+\]\s*([\s\S]*?)\s*\[\/ACTIVE VIR\]/);
    if (!m) return {};
    const body = m[1];
    const cardVir = parseCardLines(body);
    if (Object.keys(cardVir).length) return cardVir;
    return parseInlineVirLines(body);
}

function extractPicCopy(content) {
    const m = String(content || '').match(/\[PIC COPY:[^\]]+\]\s*([\s\S]*?)\s*\[\/PIC COPY\]/i);
    return m ? m[1].replace(/\s+/g, ' ').trim() : '';
}

function parseCardLines(body) {
    const vir = {};
    let picTag = '';
    const cardMatch = body.match(/\[LOCKED VISUAL CARD:[^\]]+\]([\s\S]*?)\[\/LOCKED VISUAL CARD\]/);
    if (!cardMatch) return {};
    for (const line of cardMatch[1].split('\n')) {
        const t = line.trim();
        if (!t || t.startsWith('#')) continue; // skip section-header comments (old "# --- X ---" and new "# X")
        const idx = t.indexOf(':');
        if (idx < 1) continue;
        const k = t.slice(0, idx).trim();
        const v = t.slice(idx + 1).trim();
        if (!v) continue;
        if (/^OUTFIT\s+\d+/i.test(k)) { (vir.outfit = vir.outfit || []).push(v); }
        else if (/^UNDERWEAR\s+\d+/i.test(k)) { (vir.underwear = vir.underwear || []).push(v); }
        else if (/^ACCESSORY\s+\d+/i.test(k)) { (vir.accessories = vir.accessories || []).push(v); }
        else if (/^EQUIPMENT\s+\d+/i.test(k)) { (vir.equipment = vir.equipment || []).push(v); }
        else if (/^REMOVED\s+\d+/i.test(k)) { (vir.removed = vir.removed || []).push(v); }
        else if (k === 'EXPOSURE') vir.exposure = v;
        else if (k === 'BODY_MATERIAL') vir.body_material = v;
        else if (k === 'HAIR') vir.hair = v;
        else if (k === 'HAIR_NOW') vir.hair_state = v;
        else if (k === 'EYES') vir.eyes = v;
        else if (k === 'PIC_IDENTITY') {
            // Rendered from full_name + source, and the only row that holds
            // them whole. Unparsed, "Albedo from Overlord" came back as a bare
            // "Albedo" after one update and the franchise leaked into build.
            const orig = v.match(/^(.*?),\s*an original character$/i);
            const from = v.match(/^(.*?)\s+from\s+(.+)$/i);
            if (orig) { vir.full_name = orig[1].trim(); vir.source = 'original character'; }
            else if (from) { vir.full_name = from[1].trim(); vir.source = from[2].trim(); }
            else vir.full_name = v;
        }
        else if (k === 'PIC_TAG') picTag = v;
        else if (k === 'CANON_TAG') vir.canon_tag = v.trim().toLowerCase();
        else if (k === 'GENDER') vir.gender = v;
        else if (k === 'ETHNICITY') vir.ethnicity = v;
        else if (k === 'AGE_VISIBLE') vir.age_visible = v;
        else if (k === 'SIZE_CLASS') vir.size_class = v;
        else if (k === 'HEIGHT_VISUAL') vir.height_visual = v;
        else if (k === 'PROPORTIONS') vir.proportions = v;
        else if (k === 'FACIAL_HAIR') vir.facial_hair = v;
        else if (k === 'BODY_HAIR') vir.body_hair = v;
        else if (k === 'MAKEUP_NAILS') vir.makeup_nails = v;
        else if (k === 'FACE_FEATURES') vir.face_features = v;
        else if (k === 'BROW_LASH') vir.brow_lash = v;
        else if (k === 'LIPS_TEETH') vir.lips_teeth = v;
        else if (k === 'SKIN/FUR/SCALES') vir.skin_fur_scales = v;
        else if (k === 'BODY/ANATOMY') vir.body = v; // legacy merged row
        else if (k === 'BODY') vir.body = v;
        else if (k === 'ANATOMY') vir.anatomy = v;
        else if (k === 'HANDS_FEET') vir.hands_feet = v;
        else if (k === 'POSTURE_VOICE') vir.posture_voice = v;
        else if (k === 'POSE') vir.pose = v;
        else if (k === 'EXPRESSION') vir.expression = v;
        else if (k === 'HOLDING') vir.holding = v;
        else if (k === 'CONDITION') vir.condition = v;
        else if (k === 'LOCATION_CONTEXT') vir.location_context = v;
        else if (k === 'NON-HUMAN') vir.non_human = v;
        else if (k === 'MARKS') vir.marks = v;
        else if (k === 'CHANGED') (vir.changes = vir.changes || []).push(v);
        else if (k === 'DIALOGUE_COLOR') { vir.voice_lock = vir.voice_lock || {}; vir.voice_lock.dialogue_color = v; }
        else if (k === 'VOICE') vir.voice = v;
        else if (k === 'MOOD') vir.mood = v;
        else if (k === 'PACE') vir.pace = v;
        else if (k === 'STEP') vir.step = (v.match(/^\d+/) || [v])[0];
        else if (/^BOND\s+\S/.test(k)) { (vir.bonds = vir.bonds || {})[k.replace(/^BOND\s+/, '').trim()] = v; }
        else if (k === 'IDENTITY') {
            // A bare gender word is never species or build. Entries written
            // while gender was repeated in this row carry copies of it; dropping
            // them here heals those entries on their next render.
            const GENDER_ONLY = /^(?:female|male|woman|man|girl|boy|nonbinary|non-binary)$/i;
            const parts = splitPackedFacts(v).filter(p => !GENDER_ONLY.test(p));
            if (parts[0]) vir.species = parts[0];
            const buildBits = [];
            const knownSource = String(vir.source || '').trim().toLowerCase();
            for (const part of parts.slice(1)) {
                // PIC_IDENTITY (the row above) already gave us the source.
                if (knownSource && part.toLowerCase() === knownSource) continue;
                if (!vir.source && /\b(original|canon|franchise|from)\b/i.test(part)) vir.source = part;
                else if (!vir.age_appearance && /^\d{1,2}$/.test(part)) vir.age_appearance = part;
                else if (!vir.height && /(\d+\s*cm|\bcm\b|\bfeet\b|\bft\b|tall)/i.test(part)) vir.height = part;
                else if (!vir.age_appearance && /\b(looks|mid|late|early|teen|20s|30s|40s|50s|adult|young|old)\b/i.test(part)) vir.age_appearance = part;
                else buildBits.push(part);
            }
            if (buildBits.length) vir.build = buildBits.join('; ');
        }
    }
    // A PIC_TAG row that differs from the mechanical form was supplied by the
    // model and is kept as canon_tag; a mechanical one is derived again on
    // render, so a stale tag never outlives a SOURCE_NEEDED fill-in.
    if (picTag && !vir.canon_tag) {
        const mech = mechanicalPicTag(vir.full_name || '', vir);
        const tag = picTag.trim().toLowerCase();
        if (tag && tag !== mech) vir.canon_tag = tag;
    }
    return vir;
}

function parseIdentitySummary(text, vir) {
    const parts = String(text || '').split(/\s*,\s*/).map(s => s.trim()).filter(Boolean);
    if (!parts.length) return;
    if (!vir.species) vir.species = parts[0];
    const buildBits = [];
    for (const part of parts.slice(1)) {
        if (!vir.age_appearance && /^age\b/i.test(part)) {
            vir.age_appearance = part.replace(/^age\s*/i, '').trim();
        } else if (!vir.height && /(\d+\s*cm|\bcm\b|\bfeet\b|\bft\b|tall)/i.test(part)) {
            vir.height = part;
        } else if (!vir.hair && /\bhair\b/i.test(part)) {
            vir.hair = part;
        } else if (!vir.eyes && /\beyes?\b/i.test(part)) {
            vir.eyes = part.replace(/\seyes?$/i, '').trim();
        } else if (!vir.skin_fur_scales && /\bskin\b/i.test(part)) {
            vir.skin_fur_scales = part.replace(/\sskin$/i, '').trim();
        } else {
            buildBits.push(part);
        }
    }
    if (buildBits.length && !vir.build) vir.build = buildBits.join('; ');
}

function parseInlineVirLines(body) {
    const vir = {};
    let text = String(body || '')
        .replace(/^Canonical name\+source for image prompts:.*$/gim, '')
        .replace(/^Image and continuity data\..*$/gim, '')
        .replace(/^PIC rows are copied into pictures;.*$/gim, '')
        .trim();
    if (!text) return vir;

    const sourceMatch = text.match(/(?:^|\n)Source:\s*([^.]+)\./i);
    if (sourceMatch) vir.source = sourceMatch[1].trim();

    const identityMatch = text.match(/(?:^|\n)Identity:\s*([\s\S]*?)(?=\nState:|\nLocation:|\nDialogue colour:|$)/i);
    if (identityMatch) {
        const segments = identityMatch[1].replace(/\s+/g, ' ').trim().replace(/\.$/, '').split(/\s*;\s*/).filter(Boolean);
        if (segments.length) parseIdentitySummary(segments[0], vir);
        for (const segment of segments.slice(1)) {
            if (!vir.hair && /^hair:/i.test(segment)) vir.hair = segment.replace(/^hair:\s*/i, '').trim();
            else if (!vir.eyes && /^eyes:/i.test(segment)) vir.eyes = segment.replace(/^eyes:\s*/i, '').trim();
            else if (!vir.skin_fur_scales && /^skin:/i.test(segment)) vir.skin_fur_scales = segment.replace(/^skin:\s*/i, '').trim();
            else if (!vir.face_features && /^face:/i.test(segment)) vir.face_features = segment.replace(/^face:\s*/i, '').trim();
            else if (!vir.body && /^body:/i.test(segment)) vir.body = segment.replace(/^body:\s*/i, '').trim();
            else if (!vir.marks && /^marks:/i.test(segment)) vir.marks = segment.replace(/^marks:\s*/i, '').trim();
            else if (!vir.non_human) vir.non_human = segment.trim();
        }
    }

    const stateMatch = text.match(/(?:^|\n)State:\s*([\s\S]*?)(?=\nLocation:|\nDialogue colour:|$)/i);
    if (stateMatch) {
        const segments = stateMatch[1].replace(/\s+/g, ' ').trim().replace(/\.$/, '').split(/\s*;\s*/).filter(Boolean);
        for (const segment of segments) {
            if (/^outfit:/i.test(segment)) vir.outfit = splitPackedFacts(segment.replace(/^outfit:\s*/i, ''));
            else if (/^underwear:/i.test(segment)) vir.underwear = splitPackedFacts(segment.replace(/^underwear:\s*/i, ''));
            else if (/^accessories:/i.test(segment)) vir.accessories = splitPackedFacts(segment.replace(/^accessories:\s*/i, ''));
            else if (/^holding:/i.test(segment)) vir.holding = segment.replace(/^holding:\s*/i, '').trim();
            else if (/^pose:/i.test(segment)) vir.pose = segment.replace(/^pose:\s*/i, '').trim();
            else if (/^expression:/i.test(segment)) vir.expression = segment.replace(/^expression:\s*/i, '').trim();
            else if (/^condition:/i.test(segment)) vir.condition = segment.replace(/^condition:\s*/i, '').trim();
        }
    }

    const locationMatch = text.match(/(?:^|\n)Location:\s*([^.]+)\./i);
    if (locationMatch) vir.location_context = locationMatch[1].trim();
    const colorMatch = text.match(/(?:^|\n)Dialogue colour:\s*(#[0-9a-f]{3,8})\./i);
    if (colorMatch) {
        vir.voice_lock = vir.voice_lock || {};
        vir.voice_lock.dialogue_color = colorMatch[1].trim();
    }

    if (!Object.keys(vir).length) {
        text = text.replace(/^\[VIR:[^\]]+\]\s*/i, '').trim();
        const outfitMatch = text.match(/Outfit:\s*([^.\n]+)\./i);
        if (outfitMatch) vir.outfit = splitPackedFacts(outfitMatch[1]);
        const poseTail = outfitMatch ? text.slice(text.indexOf(outfitMatch[0]) + outfitMatch[0].length).trim() : '';
        if (poseTail) {
            const stateParts = poseTail.replace(/\.$/, '').split(/\s*,\s*/).filter(Boolean);
            if (stateParts.length) {
                vir.pose = stateParts[0].trim();
                if (stateParts.length > 1) vir.expression = stateParts.slice(1).join(', ').trim();
            }
        }
        const beforeOutfit = outfitMatch ? text.slice(0, text.indexOf(outfitMatch[0])).trim() : text;
        const sentences = beforeOutfit.split(/\.\s*/).map(s => s.trim()).filter(Boolean);
        if (sentences.length) parseIdentitySummary(sentences[0].replace(/^from\s+/i, ''), vir);
        if (sentences.length > 1 && !vir.non_human) vir.non_human = sentences[1];
    }

    return vir;
}

function mergeVir(oldVir, delta) {
    if (!oldVir || typeof oldVir !== 'object') return structuredClone(delta || {});
    const result = structuredClone(oldVir);
    for (const [key, value] of Object.entries(delta || {})) {
        result[key] = value && typeof value === 'object' && !Array.isArray(value)
            ? mergeVir(result[key], value) : value;
    }
    return result;
}

// ── Piece-list merge (outfit / underwear / accessories / equipment) ─────────
// A piece is "identity, state": "pink striped paper party cone hat with gold
// elastic strap, tilted on head". The identity (colour, material, item, detail)
// is what makes an object render the same in every pic; the state is its live
// condition and changes freely. mergeVir replaces lists wholesale, so a single
// lazy "party hat" in an update used to erase the colour for every later pic.
const PIECE_LIST_FIELDS = {
    outfit: { sticky: false },
    underwear: { sticky: false },
    // Worn props persist until the story takes them off: the model routinely
    // forgets to re-list them, and a vanished accessory is the failure we fix.
    // Undressing is routine, so clothing is deliberately not sticky.
    accessories: { sticky: true },
    equipment: { sticky: true },
};

// Words that change what an object looks like. A new one appearing means the
// story changed the object, so the new wording must win.
const PIECE_DESCRIPTOR_WORDS = new Set([
    'red', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'white', 'black', 'grey', 'gray',
    'brown', 'beige', 'tan', 'gold', 'golden', 'silver', 'navy', 'teal', 'cyan', 'magenta', 'maroon',
    'cream', 'ivory', 'violet', 'lavender', 'turquoise', 'crimson', 'scarlet', 'olive', 'khaki',
    'burgundy', 'coral', 'peach', 'mint', 'lilac', 'rose', 'charcoal', 'bronze', 'copper', 'rainbow',
    'light', 'dark', 'pastel', 'pale', 'bright', 'neon', 'transparent', 'sheer',
    'cotton', 'silk', 'satin', 'lace', 'leather', 'denim', 'wool', 'woolen', 'linen', 'nylon', 'latex',
    'vinyl', 'velvet', 'plastic', 'paper', 'metal', 'steel', 'iron', 'wooden', 'wood', 'rubber',
    'fur', 'furry', 'polyester', 'spandex', 'mesh', 'knit', 'knitted', 'chiffon', 'suede', 'canvas',
    'glass', 'crystal', 'pearl', 'diamond', 'fishnet', 'lycra', 'fleece', 'flannel', 'corduroy',
    'striped', 'stripe', 'plaid', 'checkered', 'polka', 'dotted', 'floral', 'print', 'patterned',
    'camo', 'leopard', 'zebra', 'tartan', 'sequined', 'glitter', 'glittery',
]);

// State words that sit in front of the noun ("torn jeans", "wet shirt").
// Only these survive from before the head noun when a piece has no comma.
const PIECE_STATE_WORDS = new Set([
    'torn', 'ripped', 'shredded', 'wet', 'soaked', 'damp', 'drenched', 'stained', 'dirty', 'muddy',
    'bloody', 'dusty', 'open', 'unbuttoned', 'unzipped', 'untied', 'unhooked', 'loose', 'loosened',
    'crooked', 'tilted', 'askew', 'twisted', 'rumpled', 'wrinkled', 'crumpled', 'disheveled',
    'pulled', 'pushed', 'lowered', 'raised', 'lifted', 'hiked', 'rolled', 'half', 'slipping',
    'fallen', 'sliding', 'burnt', 'scorched', 'cracked', 'broken', 'bent', 'wrinkly', 'sticky',
]);

// Words that end the object's core ("hat WITH elastic strap", "hat ON the floor").
const PIECE_CORE_STOP = new Set([
    'with', 'on', 'at', 'in', 'of', 'around', 'over', 'under', 'from', 'for', 'across', 'along',
    'through', 'to', 'into', 'onto', 'by', 'behind', 'beside', 'near', 'between', 'against',
]);
// Where-it-is words. Unlike "with"/"of", these start a location, never object
// detail: "white blouse ON the bedroom floor" is still just a white blouse.
const PIECE_LOCATION_STOP = new Set([...PIECE_CORE_STOP].filter(w => !['with', 'of', 'for'].includes(w)));
const PIECE_LEAD_RE = /^\s*(?:(?:a|an|the|some|one|two)\s+)?(?:(?:pair|set)\s+of\s+)?/i;

function singularToken(word) {
    if (word.length > 4 && /(?:ch|sh|x|z|ss)es$/.test(word)) return word.slice(0, -2);
    if (word.length > 3 && word.endsWith('s') && !word.endsWith('ss')) return word.slice(0, -1);
    return word;
}
function normToken(word) {
    return singularToken(String(word || '').toLowerCase().replace(/[^a-z0-9-]/g, ''));
}
function pieceTokens(text) {
    return String(text || '').replace(PIECE_LEAD_RE, '').split(/\s+/).map(normToken).filter(Boolean);
}
function splitPiece(piece) {
    const text = String(piece || '').trim();
    const cut = text.indexOf(',');
    return cut === -1
        ? { identity: text, state: '' }
        : { identity: text.slice(0, cut).trim(), state: text.slice(cut + 1).trim() };
}
// Tokens up to the first stop word, e.g. "party cone hat" out of
// "party cone hat with gold elastic strap".
function pieceCore(identity) {
    const tokens = pieceTokens(identity);
    const stop = tokens.findIndex((t, i) => i > 0 && PIECE_CORE_STOP.has(t));
    return stop === -1 ? tokens : tokens.slice(0, stop);
}
function pieceHead(identity) {
    const core = pieceCore(identity);
    return core[core.length - 1] || '';
}
// The object's full description ("…hat with gold elastic strap"), minus any
// location tail ("…on the kitchen table").
function pieceIdentityTokens(identity) {
    const tokens = pieceTokens(identity);
    const stop = tokens.findIndex((t, i) => i > 0 && PIECE_LOCATION_STOP.has(t));
    return stop === -1 ? tokens : tokens.slice(0, stop);
}
function asPieceArray(value) {
    // "none" is the model saying the slot is empty, never an object to keep.
    const real = (p) => p && !VIR_NIL_RE.test(p);
    if (Array.isArray(value)) return value.map(v => compactPiece(v) || compactValue(v)).filter(real);
    const text = compactValue(value);
    return text ? text.split(/\s*;\s*/).filter(real) : [];
}

/**
 * How a newly written piece relates to a stored one.
 *  'none'     — a different object
 *  'richer'   — same object, the new identity says everything the old did and more
 *  'conflict' — same kind of object but a new colour/material/pattern: a real change
 *  'looser'   — same object described more vaguely (the "party hat" case)
 */
function pieceRelation(oldPiece, newPiece) {
    const oldId = splitPiece(oldPiece).identity;
    const head = pieceHead(oldId);
    if (!head) return 'none';
    const newId = splitPiece(newPiece).identity;
    // Match on the new piece's core only, so a location ("on the wooden table")
    // or a state phrase can't pass for part of the object.
    const newCore = pieceCore(newId);
    if (!newCore.includes(head)) return 'none';
    const oldTokens = new Set(pieceIdentityTokens(oldId));
    const newTokens = pieceIdentityTokens(newId);
    if (newTokens.length > oldTokens.size && [...oldTokens].every(t => newTokens.includes(t))) return 'richer';
    if (newCore.some(t => PIECE_DESCRIPTOR_WORDS.has(t) && !oldTokens.has(t))) return 'conflict';
    return 'looser';
}

// Pull the live state out of a looser restatement: the text after its comma,
// or, with no comma, pre-noun state words plus whatever follows the noun.
function looseStateOf(oldPiece, newPiece) {
    const { identity, state } = splitPiece(newPiece);
    if (state) return state;
    const oldTokens = new Set(pieceIdentityTokens(splitPiece(oldPiece).identity));
    const head = pieceHead(splitPiece(oldPiece).identity);
    const words = identity.replace(PIECE_LEAD_RE, '').split(/\s+/).filter(Boolean);
    const at = words.findIndex(w => normToken(w) === head);
    if (at === -1) return '';
    const before = words.slice(0, at).filter(w => PIECE_STATE_WORDS.has(normToken(w)));
    const after = words.slice(at + 1);
    const afterIsRestatement = after.every(w => oldTokens.has(normToken(w)));
    return [...before, ...(afterIsRestatement ? [] : after)].join(' ').trim();
}

function mergePieceList(oldList, newList, { sticky = false, removed = [] } = {}) {
    const olds = asPieceArray(oldList);
    const news = asPieceArray(newList);
    const used = new Set();
    const out = [];
    for (const piece of news) {
        let merged = piece;
        for (let i = 0; i < olds.length; i++) {
            if (used.has(i)) continue;
            const rel = pieceRelation(olds[i], piece);
            if (rel === 'none') continue;
            used.add(i);
            if (rel === 'looser') {
                // 6.9.1: the stored identity may end in a place ("handbag on her shoulder"); a new place ("on comforter
                // beside her") was appended after it, so the bag was worn and set down at once (Reina chat, 2026-11-09).
                const identity = pieceObject(splitPiece(olds[i]).identity);
                const state = looseStateOf(olds[i], piece);
                merged = state ? `${identity}, ${state}` : identity;
            }
            break;
        }
        out.push(merged);
    }
    if (sticky) olds.forEach((piece, i) => { if (!used.has(i)) out.push(piece); });
    return dropRemovedPieces(out, removed);
}

// Drop any piece the story says was taken off. Colour-conflicting removals
// ("blue hat on the table" vs a pink hat) name a different object and are ignored.
function dropRemovedPieces(list, removed) {
    const gone = asPieceArray(removed);
    if (!gone.length) return list;
    return list.filter(piece => !gone.some(r => ['looser', 'richer'].includes(pieceRelation(piece, r))));
}

/**
 * Apply the piece-aware merge on top of a plain mergeVir result.
 * Called for every update and for a re-sent "create" of a known character.
 */
function mergePieceFields(oldVir, delta, nextVir) {
    const removed = asPieceArray(delta?.removed);
    for (const [field, { sticky }] of Object.entries(PIECE_LIST_FIELDS)) {
        if (delta && delta[field] !== undefined) {
            // 6.9.1: "accessories":"none" (or "") empties a sticky list on purpose; before, an empty value kept every
            // old piece, so a school bag could never be cleared.
            nextVir[field] = sticky && !asPieceArray(delta[field]).length
                ? []
                : mergePieceList(oldVir?.[field], delta[field], { sticky, removed });
        } else if (removed.length && nextVir[field] !== undefined) {
            nextVir[field] = dropRemovedPieces(asPieceArray(nextVir[field]), removed);
        }
    }
    // 6.9.1: a new outfit takes the old outfit's attached pieces with it. Reina changed from the school uniform into a
    // slip dress and kept "red bowtie at collar" (the bowtie was part of the dropped shirt) in every picture.
    if (delta && delta.outfit !== undefined) {
        const now = asPieceArray(nextVir.outfit);
        const dropped = asPieceArray(oldVir?.outfit).filter(o => !now.some(n => samePieceObject(o, n)));
        if (dropped.length && delta.accessories === undefined && nextVir.accessories !== undefined) {
            nextVir.accessories = asPieceArray(nextVir.accessories).filter(a => {
                const core = pieceCore(splitPiece(a).identity);
                return !(core.length && dropped.some(d => { const dt = pieceTokens(d); return core.every(t => dt.includes(t)); }));
            });
        }
        // 6.16.0: the bare list of the old clothes goes with them. Simran changed from a bikini into a crop top and
        // shorts and the packet repeated "breasts, belly, hips, thighs, legs": the wears line of the new clothes lost
        // its covering words and gained old garment fragments. A packet that sends new exposure words keeps them.
        const sameText = (a, b) => compactValue(a).toLowerCase() === compactValue(b).toLowerCase();
        const dressed = now.length && !now.includes(NUDE_OUTFIT);
        if (dropped.length && dressed && nextVir.exposure && (delta.exposure === undefined || sameText(delta.exposure, oldVir?.exposure))) nextVir.exposure = '';
    }
    // A removed item that is being worn again is no longer removed.
    if (nextVir.removed !== undefined) {
        const worn = Object.keys(PIECE_LIST_FIELDS).flatMap(f => asPieceArray(nextVir[f]));
        nextVir.removed = asPieceArray(nextVir.removed).filter(r =>
            !worn.some(w => ['looser', 'richer'].includes(pieceRelation(r, w))));
        if (!nextVir.removed.length) delete nextVir.removed;
    }
    return nextVir;
}

// ── 6.9.1: one place per object ──────────────────────────────────────────────
// A bag, coat, shoe or accessory is either on a person or somewhere in the room. Bags are stored as sticky
// accessories, and the model reported "backpack on floor behind Etwin" in scene.props only, so the person's row kept
// "black canvas backpack on his shoulders" and every pasted wears line put it back on (Reina chat, 2026-11-09: the
// bags returned in 5 of 11 replies after they were put down). VIR now cross-checks its own stores after each packet
// and on every rebuild: a piece sent with a furniture place ("handbag on comforter beside her") is set down, and a
// piece PROPS holds is off the person. The room always wins: the model echoes stored rows ("backpack on his
// shoulders") long after the bag was put down, so a re-sent row is no proof of a pick-up; a pick-up drops the
// object from props, which the preset asks for.
const CARRY_FIELDS = ['outfit', 'underwear', 'accessories', 'equipment'];
const BODY_PLACE_RE = /\b(?:her|his|their|its|[a-z][\w-]*'s)\s+(?:(?:left|right|upper|lower|bare|own|both)\s+)?(?:shoulders?|back|wrists?|neck|head|ears?|earlobes?|fingers?|hips?|waist|hands?|arms?|forearms?|chest|collar|hair|ankles?|thighs?|belt|lap|face|nose|forehead|torso|body|feet|foot|legs?|knees?|breasts?|navel|lips?|mouth|throat|braid|ponytail|bun|belly|stomach|tail|horns?|elbows?|palms?)\b/i;
const FURNITURE_RE = /\b(floor|ground|bed|comforter|blanket|duvet|sheets?|mattress|pillows?|sofa|couch|table|nightstand|chair|armchair|stool|desk|counter|shelf|shelves|rack|hook|hanger|closet|wardrobe|drawer|dresser|bench|seat|corner|doorway|wall|rug|carpet|tatami|futon|cabinet|basket|hamper|backseat|trunk|sink|bathtub|tub|locker|tray|ledge|windowsill|sill|stairs|porch|lawn|grass|sand|bag|box)\b/i;
const SET_DOWN_PLACE_RE = /^(?:(?:lies|lying|laid|sits|sitting|hangs|hanging|hung|draped|folded|tossed|thrown|left|dropped|set|placed|put|stuffed|leaning|leans|rests|resting|kicked|piled|now)\s+)*(?:on|onto|in|inside|at|beside|next to|under|underneath|by|near|against|over|across|behind|in front of)\b/i;

// Where a piece is now: the last comma part that is a place, else the place at the end of its identity.
function pieceCurrentPlace(piece) {
    const segs = String(piece || '').split(',').map(s => s.trim()).filter(Boolean);
    for (let i = segs.length - 1; i >= 1; i--) if (SET_DOWN_PLACE_RE.test(segs[i]) && (FURNITURE_RE.test(segs[i]) || BODY_PLACE_RE.test(segs[i]))) return segs[i];
    const words = (segs[0] || '').split(/\s+/);
    const at = words.findIndex((w, i) => i > 0 && PIECE_LOCATION_STOP.has(normToken(w)));
    if (at === -1) return '';
    const tail = words.slice(at).join(' ');
    return FURNITURE_RE.test(tail) || BODY_PLACE_RE.test(tail) ? tail : '';
}
// The object without its place: "black leather handbag on her shoulder" -> "black leather handbag". Only a real place
// is cut ("coat over a white dress shirt" keeps its layer words).
function pieceObject(identity) {
    const text = String(identity || '').trim();
    const words = text.split(/\s+/);
    const at = words.findIndex((w, i) => i > 0 && PIECE_LOCATION_STOP.has(normToken(w)));
    if (at === -1) return text;
    const tail = words.slice(at).join(' ');
    return FURNITURE_RE.test(tail) || BODY_PLACE_RE.test(tail) ? words.slice(0, at).join(' ') : text;
}
function isSetDownPiece(piece) {
    const place = pieceCurrentPlace(piece);
    return Boolean(place) && FURNITURE_RE.test(place) && !BODY_PLACE_RE.test(place);
}
function samePieceObject(a, b) {
    const x = pieceObject(splitPiece(a).identity), y = pieceObject(splitPiece(b).identity);
    return ['looser', 'richer'].includes(pieceRelation(x, y)) || ['looser', 'richer'].includes(pieceRelation(y, x));
}
function addRemovedPiece(vir, text) {
    const list = asPieceArray(vir.removed).filter(r => !samePieceObject(r, text));
    list.push(text);
    vir.removed = list.slice(-8);
}
function splitProps(text) {
    return String(text || '').split(/\s*;\s*/).map(s => s.trim().replace(/\.+$/, '')).filter(s => s && !VIR_NIL_RE.test(s));
}
function nameInText(text, name) {
    const forms = [String(name || '').trim(), String(name || '').trim().split(/\s+/)[0]].filter(Boolean);
    return forms.some(f => new RegExp(`\\b${escapeRe(f)}\\b`, 'i').test(String(text || '')));
}
function propPlace(prop) {
    const words = String(prop || '').split(/\s+/);
    const at = words.findIndex((w, i) => i > 0 && PIECE_LOCATION_STOP.has(normToken(w)));
    return at === -1 ? '' : words.slice(at).join(' ');
}

/** Cross-check people against the room. Returns true when a card or the scene changed. */
function reconcileCarriedProps(data) {
    if (!data) return false;
    const sceneEntry = findSceneEntry(data);
    const scene = sceneEntry ? parseSceneEntry(sceneEntry.content || '') : null;
    let props = scene ? splitProps(scene.props) : [];
    let sceneChanged = false;
    const people = characterEntries(data).map(([, entry]) => ({ name: characterEntryName(entry), vir: entryVir(entry), changed: false }))
        .filter(p => p.name);
    // 1. A piece written with a furniture place is set down: off the person, into the room.
    for (const p of people) {
        for (const f of CARRY_FIELDS) {
            const list = asPieceArray(p.vir[f]);
            if (!list.length) continue;
            const keep = list.filter(piece => !isSetDownPiece(piece));
            if (keep.length === list.length) continue;
            for (const piece of list.filter(isSetDownPiece)) {
                const object = pieceObject(splitPiece(piece).identity);
                const place = pieceCurrentPlace(piece).replace(/\b(beside|next to|near|behind|by|under|in front of)\s+(her|him|them)\b/gi, `$1 ${p.name}`);
                addRemovedPiece(p.vir, `${object}, ${place}`);
                if (scene && !props.some(x => samePieceObject(x, object))) { props.push(`${object} ${place}`); sceneChanged = true; }
            }
            p.vir[f] = keep;
            p.changed = true;
        }
    }
    // 2. A piece the room holds is not on the person.
    if (scene && props.length) {
        const keepProps = [];
        for (const prop of props) {
            const hits = [];
            for (const p of people) for (const f of CARRY_FIELDS) for (const piece of asPieceArray(p.vir[f])) if (samePieceObject(piece, prop)) hits.push({ p, f, piece });
            if (!hits.length) { keepProps.push(prop); continue; }
            let owners = [...new Set(hits.map(h => h.p))];
            if (owners.length > 1) {
                const named = owners.filter(o => nameInText(prop, o.name));
                if (named.length !== 1) { keepProps.push(prop); continue; }
                owners = named;
            }
            const owner = owners[0];
            for (const h of hits.filter(x => x.p === owner)) {
                const list = asPieceArray(owner.vir[h.f]);
                // Never strip the last garment by inference: an empty outfit draws nude. A stated "removed" still does.
                if (h.f === 'outfit' && list.length <= 1) continue;
                owner.vir[h.f] = list.filter(x => x !== h.piece);
                const place = propPlace(prop);
                addRemovedPiece(owner.vir, place ? `${pieceObject(splitPiece(h.piece).identity)}, ${place}` : pieceObject(splitPiece(h.piece).identity));
                owner.changed = true;
            }
            keepProps.push(prop);
        }
        props = keepProps;
    }
    for (const p of people) if (p.changed) upsertCharacter(data, p.name, { vir: p.vir });
    if (scene && sceneChanged) {
        scene.props = props.join('; ');
        sceneEntry.content = renderSceneEntry(scene);
    }
    return sceneChanged || people.some(p => p.changed);
}

function canonicalizeName(rawName, payload) {
    const aliases = uniqueClean(payload?.aliases || []);
    let canonical = String(rawName || '').trim();
    canonical = canonical.replace(/\s*[(\[][^)\]]*[)\]]\s*/g, ' ').trim();
    canonical = canonical.replace(/\s+/g, ' ').trim();
    return { canonical, aliases };
}

// ============================================================================
// CHARACTER ENTRY MANAGEMENT
// ============================================================================
function characterEntryName(entry) {
    const commentName = String(entry?.comment || '').replace(/^VIR:\s*/i, '').trim();
    if (commentName && commentName !== entry?.comment) return commentName;
    const m = String(entry?.content || '').match(/\[ACTIVE VIR:\s*([^\]]+)\]/i);
    return m?.[1]?.trim() || '';
}
function characterEntries(data) {
    return Object.entries(getEntries(data)).filter(([, entry]) => {
        if (!entry) return false;
        // v6 §3.2: also exclude the new Recovery entry from the per-character views.
        if (entry.comment === 'FF4 VIR Rules' || entry.comment === 'FF4 VIR Recovery' ||
            entry.comment === 'FF4 FF4_STATE' || entry.comment === 'FF4 VIR Roster' ||
            entry.comment === SCENE_ENTRY_COMMENT || entry.comment === PICBLOCK_ENTRY_COMMENT) return false;
        return Boolean(characterEntryName(entry));
    });
}
function characterCount(data) { return characterEntries(data).length; }
function findCharacterEntry(data, name) {
    const targetCased = canonicalizeName(name).canonical;
    const target = targetCased.toLowerCase();
    if (!target) return undefined;
    // 6.11.0: the local source-backed memory (regex/memory-v5.js) writes its "[STMB] Source-backed scene" entries into
    // this same chat book, keyed with lowercase story words and names. They are never a person's card; one that an
    // older version already adopted (its comment is "VIR: Name" now) stays that person's card.
    const memoryEntry = entry => (entry.stmemorybooks || /^\[STMB\]/i.test(String(entry.comment || ''))) && !characterEntryName(entry);
    const candidates = Object.values(getEntries(data)).filter(entry => entry && !memoryEntry(entry) && entry.comment !== 'FF4 VIR Rules' &&
        entry.comment !== 'FF4 VIR Recovery' && entry.comment !== 'FF4 VIR Roster' && entry.comment !== SCENE_ENTRY_COMMENT && entry.comment !== PICBLOCK_ENTRY_COMMENT);
    const exact = candidates.find(entry => {
        const entryName = String(entry.comment || '').replace(/^VIR:\s*/i, '');
        if (canonicalizeName(entryName).canonical.toLowerCase() === target) return true;
        if (String(entry.content || '').toLowerCase().includes(`[active vir: ${target}]`)) return true;
        // 6.10.0: a key counts as this person's alias only in the spelling the packet uses. Other tools add lowercase
        // search keywords to a card ("emi", "yuki" on Hana's card): matched without case, two new people were merged
        // into Hana's card and never got cards of their own (V6 live test, five-person chat).
        return (entry.key || []).some(key => canonicalizeName(key).canonical === targetCased);
    });
    if (exact) return exact;
    // "Margit" and "Margit Varga" are one person: match on the first name when
    // exactly one stored character shares it, instead of opening a second card.
    const first = target.split(' ')[0];
    if (first.length < 3) return undefined;
    const byFirst = candidates.filter(entry => {
        const n = canonicalizeName(String(entry.comment || '').replace(/^VIR:\s*/i, '')).canonical.toLowerCase();
        return n && (n === first || n.split(' ')[0] === first);
    });
    return byFirst.length === 1 ? byFirst[0] : undefined;
}

// 6.9.0: the stored fields ride the entry as JSON beside the rendered card, so a trimmed render (the Detailed cap
// drops HAIR_NOW/EQUIPMENT/REMOVED/LOCATION_CONTEXT) or a lossy template no longer loses data on the next parse.
// The hash ties the JSON to the rendered text: a card edited by hand in the lorebook editor falls back to the parse.
function stampEntryVir(entry, vir) {
    if (!entry || !vir || typeof vir !== 'object') return;
    entry.ff4vir = { v: 1, hash: hashString(String(entry.content || '')), vir: structuredClone(vir) };
}
function entryVir(entry) {
    const content = String(entry?.content || '');
    const stored = entry?.ff4vir;
    if (stored && stored.v === 1 && stored.vir && typeof stored.vir === 'object' && stored.hash === hashString(content)) return structuredClone(stored.vir);
    return parseActiveVir(content);
}

const NATURAL_COVER_RE = /\b(fur|furred|furry|scales|scaled|scaly|hide|feathers?|feathered|plating|chitin|slime|carapace|shell)\b/i;
function isBareCreature(vir = {}) {
    const species = compactValue(vir.species || '');
    if (!species || /^(human|humanoid|person|man|woman)$/i.test(species.trim())) return false;
    return NATURAL_COVER_RE.test([species, vir.skin_fur_scales, vir.skin, vir.non_human, vir.body_material].map(x => compactValue(x || '')).join(' '));
}
function upsertCharacter(data, name, payload) {
    if (!name || !payload) return null;
    const entries = getEntries(data);
    const nameInfo = canonicalizeName(name, payload);
    name = nameInfo.canonical;
    const aliases = uniqueClean([...(Array.isArray(payload.aliases) ? payload.aliases : []), ...nameInfo.aliases]);
    const vir = payload.vir || payload;
    // 6.12.0: the nude marker is for people. A creature in its own fur, scales or feathers has no clothes to name.
    if (Array.isArray(vir.outfit) && vir.outfit.length === 1 && vir.outfit[0] === NUDE_OUTFIT && isBareCreature(vir)) vir.outfit = [];
    const key = uniqueClean([name, ...aliases]);
    let entry = findCharacterEntry(data, name);
    if (!entry) {
        const uid = nextUid(data);
        entry = enforceVirRecursionFlags(makeEntry({
            uid, key, comment: `VIR: ${name}`, content: characterContent(name, { vir }),
            constant: false,  // tier system applies actual constant flag
            order: TIER.OFFSCREEN.order, depth: TIER.OFFSCREEN.depth, position: 4,
        }));
        entries[uid] = entry;
    } else {
        // Keep the stored name; a longer or shorter form of it becomes an alias
        // key, so the card is not renamed back and forth between turns.
        const storedName = characterEntryName(entry) || name;
        entry.key = uniqueClean([...(entry.key || []), ...key, storedName]);
        entry.comment = `VIR: ${storedName}`;
        entry.content = characterContent(storedName, { vir });
        entry.disable = false;
        enforceVirRecursionFlags(entry);
    }
    stampEntryVir(entry, vir);
    return entry;
}

// v6 P1-6 — detect sparse VIR (corrupted or partially populated entries).
// Used by applyDelta() to decide whether to merge or replace.
const VIR_CORE_ANCHORS = ['species', 'hair', 'eyes', 'age_appearance', 'build', 'skin_fur_scales'];
function entryIsSparse(vir) {
    if (!vir || typeof vir !== 'object') return true;
    const populated = VIR_CORE_ANCHORS.filter(k => {
        const v = vir[k] || (k === 'skin_fur_scales' && (vir.skin || vir.fur || vir.scales));
        return typeof v === 'string' && v.trim().length > 0;
    }).length;
    return populated < Math.ceil(VIR_CORE_ANCHORS.length * 0.4); // < 40% populated
}
function deltaIsSubstantive(delta) {
    if (!delta || typeof delta !== 'object') return false;
    const populated = VIR_CORE_ANCHORS.filter(k => {
        const v = delta[k] || (k === 'skin_fur_scales' && (delta.skin || delta.fur || delta.scales));
        return typeof v === 'string' && v.trim().length > 0;
    }).length;
    return populated >= Math.ceil(VIR_CORE_ANCHORS.length * 0.5); // ≥ 50%
}

function applyDelta(data, name, delta) {
    if (!name || !delta) return;
    name = canonicalizeName(name, delta).canonical;
    const current = findCharacterEntry(data, name);
    const oldVir = current ? entryVir(current) : {};
    if (current) checkVirDrift(name, oldVir, delta);
    // v6 P1-6: if the stored entry is sparse AND the incoming delta is substantive
    // (looks more like a refresh than a delta), use the delta as the new ground
    // truth instead of merging missing fields onto a corrupted base. Prevents
    // perpetual sparseness for characters whose first save was incomplete.
    // Identity lock: a stored identity word changes only when the packet
    // declares why ("identity_change": "hair turned white from the curse").
    // Undeclared rewording was the main source of face/body drift between
    // pictures; an empty value never erases an identity field.
    // 6.9.0: a per-field declaration ({"hair": "cut short by the barber"} or ["hair"]) unlocks only those fields;
    // a string or true still unlocks every identity field, as before.
    let ic = delta.identity_change;
    if (typeof ic === 'string') {
        const segs = ic.split(/\s*;\s*/).map(x => x.trim()).filter(Boolean);
        const pairs = segs.map(x => x.match(/^([a-z_]+)\s*:\s*(.+)$/i)).filter(Boolean);
        if (segs.length && pairs.length === segs.length && pairs.every(m => IDENTITY_LOCK_FIELDS.includes(m[1].toLowerCase()))) ic = Object.fromEntries(pairs.map(m => [m[1].toLowerCase(), m[2].trim()]));
    }
    const fieldUnlocks = new Set(ic && typeof ic === 'object' ? (Array.isArray(ic) ? ic : Object.keys(ic)).map(f => String(f).trim()).filter(Boolean) : []);
    const declared = typeof ic === 'string' ? ic.trim()
        : ic === true ? 'declared change'
        : fieldUnlocks.size ? [...fieldUnlocks].map(f => Array.isArray(ic) ? f : `${f}: ${String(ic[f] ?? '').trim()}`).join('; ') : '';
    delete delta.identity_change;
    const unlockedAll = (typeof ic === 'string' && Boolean(declared)) || ic === true || consumeIdentityUnlock(name);
    if (current && settings().identityLock !== false && !unlockedAll) {
        const kept = [];
        for (const field of IDENTITY_LOCK_FIELDS) {
            if (!(field in delta)) continue;
            if (fieldUnlocks.has(field)) continue;
            const oldV = String(oldVir[field] ?? '').trim();
            if (!oldV) continue;
            // A full_name that only repeats the short name is a placeholder: the SOURCE_NEEDED fill-in may replace it.
            if (field === 'full_name' && oldV.toLowerCase() === String(name || '').trim().toLowerCase()) continue;
            const newV = String(delta[field] ?? '').trim();
            if (!newV || VIR_NIL_RE.test(newV)) { delete delta[field]; continue; }
            // 6.17.0: a voice without a sample line may be replaced once by one that has it (the VOICE_NEEDED upgrade).
            if (field === 'voice' && !voiceHasSample(oldV) && voiceHasSample(newV)) continue;
            // 6.18.0: the same for a voice without a talking style (type, words, marks, a sample that shows them).
            if (field === 'voice' && !voiceHasStyle(oldV) && voiceHasStyle(newV)) continue;
            if (newV !== oldV) { kept.push(field); delete delta[field]; }
        }
        if (kept.length) pendingIdentityNotes.push(`identity kept for ${name} (${kept.join(', ')}); declare "identity_change" when the story changes a look`);
    }
    let nextVir;
    if (current && entryIsSparse(oldVir) && deltaIsSubstantive(delta)) {
        log(`Delta backfill: ${name} stored entry sparse, incoming delta substantive — using delta as base`);
        nextVir = mergeVir(oldVir, delta); // delta wins, old fields only fill gaps
    } else {
        nextVir = mergeVir(oldVir, delta);
    }
    if (declared) {
        const stamp = new Date().toISOString().slice(0, 10);
        nextVir.changes = [...(Array.isArray(oldVir.changes) ? oldVir.changes : []), `${stamp} - ${declared}`].slice(-3);
    }
    // Lists (clothing, accessories) need more than mergeVir's wholesale
    // replace: keep locked identities, take new states, honour removals.
    mergePieceFields(oldVir, delta, nextVir);
    return upsertCharacter(data, name, { vir: nextVir });
}

// Fields that make a face and body render the same in every picture. They
// change only with a declared reason (magic, potion, curse, transformation,
// aging, a new scar, a haircut, or a human correction), which is kept as a
// CHANGED row so later turns treat the new look as canon.
const IDENTITY_LOCK_FIELDS = ['species', 'gender', 'ethnicity', 'age_visible', 'skin_fur_scales', 'hair', 'eyes', 'face_features', 'brow_lash', 'lips_teeth', 'marks', 'build', 'proportions', 'body', 'anatomy', 'body_material', 'size_class', 'height_visual', 'non_human', 'full_name', 'source', 'voice', 'pace'];
let pendingIdentityNotes = [];
function consumeIdentityUnlock(name) {
    const st = settings();
    const target = String(st.identityUnlock || '').trim().toLowerCase();
    if (!target) return false;
    if (target !== '*' && target !== canonicalizeName(name).canonical.toLowerCase()) return false;
    st.identityUnlock = '';
    saveSettingsDebounced();
    return true;
}

// ============================================================================
// USER PERSONA SEEDING (Phase 1)
// Two paths now keep {{user}} tracked:
//  1. This seeder — reads the active persona description, extracts a best-effort
//     VIR, and seeds a pinned entry. Requires a non-empty persona description.
//  2. The VIR contract also instructs the AI to draft a {{user}} VIR entry from
//     the story itself, so {{user}} is tracked even with a blank persona.
// When both fire, they converge on the same name-keyed entry; the seeder backs
// off once the AI has enriched it (see aiEnriched check below).
// ============================================================================

// Lightweight extraction of structured fields from a freeform persona
// description. Handles "Key: value", "**Key:** value", "- Key: value".
function personaToVir(desc) {
    const text = String(desc || '');
    if (!text.trim()) return null;
    const vir = {};
    const grab = (patterns) => {
        for (const re of patterns) {
            const m = text.match(re);
            if (m && m[1] && m[1].trim()) return m[1].trim().replace(/\s+/g, ' ').slice(0, 200);
        }
        return '';
    };
    // The label alternatives must be grouped. Unwrapped, "species|race" made the
    // `|` split the whole pattern, so every multi-label field (species, age,
    // build, ...) silently failed to match a persona line like "Species: goblin".
    const k = (label) => [
        new RegExp(`(?:^|\\n)\\s*\\**\\s*(?:${label})\\s*\\**\\s*[:\\-=]\\s*([^\\n]+)`, 'i'),
    ];
    const look = grab(k('look|appearance|visual|looks'));
    const nationality = grab(k('nationality|ethnicity'));
    const personaName = grab(k('name'));

    vir.species = grab(k('species|race'));
    // Guess gender only. Species used to be guessed as "adult human male" from
    // a pronoun, which then rode into every pic — a goblin {{user}} was
    // described as "an adult human male" in the prompt. A persona that does not
    // state a species leaves it blank so the card, scenario and the AI's first
    // VIR can set it.
    if (!vir.gender) {
        // 6.9.0: only an explicit gender word counts; a pronoun in a persona that talks about someone else used to
        // set the player's gender.
        if (/\b(man|male|guy|boy|gentleman)\b/i.test(text)) vir.gender = 'male';
        else if (/\b(woman|female|girl|lady)\b/i.test(text)) vir.gender = 'female';
    }
    vir.age_appearance = grab(k('age|years? old|demographics'));
    vir.height = grab(k('height'));
    vir.build = grab(k('build|physique|body type'));
    vir.hair = grab(k('hair'));
    vir.eyes = grab(k('eyes?|eye colou?r'));
    vir.skin_fur_scales = grab(k('skin|complexion'));
    vir.body = grab(k('body|figure'));
    vir.face_features = grab(k('face|facial features'));
    vir.marks = grab(k('marks|scars|tattoos|piercings'));
    const outfit = grab(k('outfit|clothing|attire|wears|wearing|clothes'));
    if (outfit) vir.outfit = [outfit];
    const accessories = grab(k('accessor(?:y|ies)|jewelry'));
    if (accessories) vir.accessories = [accessories];

    const visualText = [look, text].filter(Boolean).join('\n');
    if (!vir.age_appearance) {
        const m = visualText.match(/\b(?:age\s*)?(\d{2})\b/);
        if (m) vir.age_appearance = `${m[1]} years old`;
    }
    if (!vir.height && /\btall\b/i.test(visualText)) vir.height = 'tall';
    if (!vir.build) {
        const bits = [];
        for (const word of ['muscular', 'fit', 'lean', 'slim', 'average build', 'broad shoulders', 'defined physique', 'fat', 'big']) {
            if (new RegExp(`\\b${word.replace(/\s+/g, '\\s+')}\\b`, 'i').test(visualText)) bits.push(word);
        }
        if (bits.length) vir.build = uniqueClean(bits).join('; ');
    }
    if (!vir.hair) {
        const m = visualText.match(/\b((?:jet-black|black|dark brown|brown|blond|blonde|red|white|silver|gray|grey)[^.;,\n]{0,45}\bhair)\b/i);
        if (m) vir.hair = m[1];
    }
    if (!vir.eyes) {
        const m = visualText.match(/\b((?:sharp\s+)?(?:dark|black|brown|blue|green|gray|grey|gold|amber)[^.;,\n]{0,35}\beyes)\b/i);
        if (m) vir.eyes = m[1].replace(/\beyes$/i, '').trim();
    }
    if (!vir.skin_fur_scales) {
        const m = visualText.match(/\b(golden-brown skin|brown skin|dark skin|light skin|pale skin|tan skin|fair skin|olive skin)\b/i);
        if (m) vir.skin_fur_scales = m[1];
    }
    if (!vir.body && look) vir.body = look;
    if (nationality && !String(vir.body || '').toLowerCase().includes(nationality.toLowerCase())) {
        vir.body = compactValue([nationality, vir.body]);
    }
    if (personaName) vir.aliases = [personaName];

    // Whatever we couldn't field-map: keep the raw description as context so
    // the AI has the source material when it later emits a delta.
    vir.persona_source = text.replace(/\s+/g, ' ').trim().slice(0, 1200);
    // Drop empty keys
    for (const key of Object.keys(vir)) {
        if (!vir[key] || (Array.isArray(vir[key]) && !vir[key].length)) delete vir[key];
    }
    return Object.keys(vir).length ? vir : null;
}

function virVisualCompleteness(vir = {}) {
    let score = 0;
    for (const key of ['species', 'age_appearance', 'height', 'build', 'hair', 'eyes', 'skin_fur_scales', 'body', 'face_features', 'marks']) {
        if (vir[key]) score++;
    }
    if (Array.isArray(vir.outfit) && vir.outfit.length) score += Math.min(2, vir.outfit.length);
    if (Array.isArray(vir.accessories) && vir.accessories.length) score++;
    return score;
}

function isWeakUserVir(vir = {}) {
    if (virVisualCompleteness(vir) < 8) return true;
    // A blank species is now the normal seeded state (see the persona extractor),
    // so it counts as weak too and the AI's first real VIR replaces it.
    const weakBody = /^(adult )?human( male| female)?$|^$/i.test(String(vir.species || '').trim())
        && /^(average build|slim|fit|tall)?$/i.test(String(vir.build || '').trim());
    const weakOutfit = !Array.isArray(vir.outfit) || vir.outfit.length < 2
        || vir.outfit.some(x => /^(casual dark clothes|casual clothes|clothes|outfit)$/i.test(String(x).trim()));
    return weakBody || weakOutfit || !vir.hair || !vir.eyes || !vir.skin_fur_scales;
}

// Seed (or refresh) the {{user}} persona VIR entry and pin it.
function seedUserPersonaVir(worldName, data) {
    try {
        if (settings().seedUserPersona === false) return;
        const personaName = String(name1 || '').trim();
        const desc = String(power_user?.persona_description || '').trim();
        if (!personaName || !desc) return;

        const vir = personaToVir(desc);
        if (!vir) return;

        const existing = findCharacterEntry(data, personaName);
        let finalVir = vir;
        if (existing) {
            // Don't clobber an entry the AI has already enriched — only seed
            // if the entry still looks like a bare seed (no AI delta yet).
            const existingVir = entryVir(existing);
            const aiEnriched = !isWeakUserVir(existingVir) && (existingVir.hair_state ||
                existingVir.condition || existingVir.holding);
            if (aiEnriched) return;
            // 6.9.0: fill-only. The persona text used to win over fields the AI had already written for the
            // player (Etwin lost his species and outfit on every chat open).
            finalVir = mergeVir(vir, existingVir);
        }
        const entry = upsertCharacter(data, personaName, { vir: finalVir });
        if (!entry) return;
        // Tag so we can recognise the user persona entry later.
        entry.comment = `VIR: ${personaName}`;
        if (Array.isArray(entry.key) && !entry.key.includes('{{user}}')) {
            entry.key = [...entry.key, '{{user}}'];
        }
        // Pin it — the user is always in scene.
        const canonical = canonicalizeName(personaName).canonical;
        if (pinCharacter(worldName, canonical)) {
            log(`Seeded user persona VIR: ${personaName} (pinned)`);
        } else {
            log(`Seeded user persona VIR: ${personaName} (already pinned)`);
        }
    } catch (e) {
        warn('seedUserPersonaVir failed', e);
    }
}

// ============================================================================
// SMART TIER APPLICATION
// ============================================================================
function setActiveFlags(data, activeNames, pinnedNames = new Set(), recallNames = new Set()) {
    const smart = settings().smartTiers !== false;
    for (const entry of Object.values(getEntries(data))) {
        // Skip non-character entries — character-tier flags don't apply to them.
        // v6: also skip the new Recovery entry whose constant flag is managed
        // separately by ensureRecoveryEntry().
        if (!entry || entry.comment === RULES_ENTRY_COMMENT || entry.comment === RECOVERY_ENTRY_COMMENT ||
            entry.comment === 'FF4 FF4_STATE' || entry.comment === 'FF4 VIR Roster' ||
            entry.comment === SCENE_ENTRY_COMMENT || entry.comment === PICBLOCK_ENTRY_COMMENT) continue;
        const name = characterEntryName(entry);
        if (!name) continue;
        normalizeLegacyPicCopy(entry);
        enforceVirRecursionFlags(entry);
        const userEntry = isUserVirEntry(entry);
        // Pinned and on-scene characters are always injected: as keyword-only
        // entries their locked card vanished whenever the last few messages
        // called them "she", and the next pic re-invented their look.
        if (pinnedNames.has(name)) {
            entry.constant = true; entry.order = TIER.PINNED.order; entry.depth = TIER.PINNED.depth;
        } else if (activeNames.has(name)) {
            entry.constant = true; entry.order = TIER.ACTIVE.order; entry.depth = TIER.ACTIVE.depth;
        } else if (recallNames.has(name)) {
            entry.constant = userEntry; entry.order = TIER.RECALL.order; entry.depth = TIER.RECALL.depth;
        } else {
            // OFFSCREEN — smart mode: keyword-only (no constant); else: behave like active
            if (smart) {
                entry.constant = userEntry; entry.order = TIER.OFFSCREEN.order; entry.depth = TIER.OFFSCREEN.depth;
            } else {
                entry.constant = userEntry; entry.order = TIER.ACTIVE.order; entry.depth = TIER.ACTIVE.depth;
            }
        }
    }
}

// Pinned and on-scene cards are constant (sent every turn); recall and
// offscreen cards are keyword-gated (sent when the name appears).
function getCharacterTierInfo(entry, name, pinnedNames = new Set(), recallMap = {}) {
    if (pinnedNames.has(name)) return { tier: 'PIN', color: '#FFD180', reason: 'pinned (constant, every turn)' };
    if (recallMap[name]) return { tier: `RCL${recallMap[name]}`, color: '#B39DDB', reason: `recall ${recallMap[name]} turns (keyword-gated)` };
    if (entry?.order === TIER.ACTIVE.order && entry?.depth === TIER.ACTIVE.depth) {
        return { tier: 'ACT', color: '#A5D6A7', reason: 'on scene (constant, every turn)' };
    }
    return { tier: 'OFF', color: '#aab4c0', reason: 'offscreen (keyword-gated)' };
}

// Recall: keep a character near the active cards for N turns.
async function recallCharacter(worldName, canonical, turns) {
    recallForWrite(worldName)[canonical] = turns;
    saveVirData(worldName);
    await reapplyTiers();
}

// Row actions shared by the panel buttons and the harness/diagnostics API.
async function runRowAction(action, name, opts = {}) {
    const worldName = currentWorldName();
    if (!worldName || !name) return 'no active chat';
    const canonical = canonicalizeName(name).canonical;
    const notify = msg => { if (opts.silent !== true && typeof toastr !== 'undefined') toastr.info(msg, 'FF4 VIR'); return msg; };
    switch (action) {
        case 'pin': pinCharacter(worldName, canonical); await reapplyTiers(); return notify(`${canonical} pinned.`);
        case 'park': unpinCharacter(worldName, canonical); await reapplyTiers(); return notify(`${canonical} unpinned.`);
        case 'recall': {
            const turns = opts.turns || settings().recallTurnsDefault || 8;
            await recallCharacter(worldName, canonical, turns);
            return notify(`${canonical} recalled for ${turns} turns.`);
        }
        case 'unlock': {
            settings().identityUnlock = canonical;
            saveSettingsDebounced();
            return notify(`${canonical} unlocked: the next VIR packet or 🔄 refresh may change the locked look.`);
        }
        case 'rerender': {
            const data = await loadWorldInfo(worldName);
            const entry = data ? findCharacterEntry(data, canonical) : null;
            if (!entry) return notify(`${canonical}: no card found.`);
            const target = resolveTemplateMode(getEffectiveTemplate()).label;
            if (!canRerenderLocally(entry.content, target)) return notify(`${canonical}: the stored card has fewer fields than ${target}; use the AI 🔄.`);
            const vir = entryVir(entry);
            const next = characterContent(characterEntryName(entry) || canonical, { vir }, target);
            if (next === entry.content) return notify(`${canonical}: card already up to date.`);
            entry.content = next;
            stampEntryVir(entry, vir);
            await saveWorldInfo(worldName, data, true);
            await updateWorldInfoList();
            return notify(`${canonical}: card re-rendered from stored fields (${target}).`);
        }
        case 'delete': {
            if (opts.confirm !== false) {
                let ok = false;
                try {
                    ok = typeof Popup?.show?.confirm === 'function'
                        ? await Popup.show.confirm('Delete VIR card', `Delete <b>${escapeHtml(canonical)}</b>'s card, pin and recall records from this chat's VIR lorebook? The AI will re-create a fresh card when the character next appears.`)
                        : confirm(`Delete ${canonical}'s VIR card?`);
                } catch { ok = confirm(`Delete ${canonical}'s VIR card?`); }
                if (!ok) return 'cancelled';
            }
            const data = await loadWorldInfo(worldName);
            if (!data) return notify('could not load lorebook');
            const entries = getEntries(data);
            let removed = 0;
            for (const [uid, entry] of characterEntries(data)) {
                if (characterEntryName(entry) === canonical || canonicalizeName(characterEntryName(entry)).canonical === canonical) { delete entries[uid]; removed++; }
            }
            unpinCharacter(worldName, canonical);
            delete recallForWrite(worldName)[canonical];
            saveVirData(worldName);
            await saveWorldInfo(worldName, data, true);
            await updateWorldInfoList();
            return notify(removed ? `${canonical}: card deleted.` : `${canonical}: no card found.`);
        }
        default: return `unknown action ${action}`;
    }
}
// ============================================================================
// DIALOGUE COLOR AUTO-ASSIGNMENT (palette, light/bright only for dark theme)
// ============================================================================
function assignDialogueColors(data) {
    const chars = characterEntries(data);
    const used = new Set();
    const queue = [];
    for (const [, entry] of chars) {
        const name = characterEntryName(entry);
        if (!name) continue;
        const vir = entryVir(entry);
        if (vir?.voice_lock?.dialogue_color) used.add(String(vir.voice_lock.dialogue_color).toUpperCase());
        else queue.push({ entry, name, vir });
    }
    let changed = false;
    for (const { entry, name, vir } of queue) {
        const available = DIALOGUE_PALETTE.find(c => !used.has(c.toUpperCase()));
        const color = available || DIALOGUE_PALETTE[Math.floor(Math.random() * DIALOGUE_PALETTE.length)];
        used.add(color.toUpperCase());
        if (!vir.voice_lock) vir.voice_lock = {};
        vir.voice_lock.dialogue_color = color;
        entry.content = characterContent(name, { vir });
        changed = true;
    }
    return changed;
}

// ============================================================================
// FF4_STATE — REMOVED from lorebook (v5.1.0)
// State is now injected via setExtensionPrompt only. This function cleans up
// any leftover FF4_STATE lorebook entry from previous versions.
// ============================================================================
function ensureFF4StateEntry(data) {
    const entries = getEntries(data);
    const entry = Object.values(entries).find(e => e?.comment === 'FF4 FF4_STATE');
    if (entry) {
        delete entries[entry.uid];
        log('Removed obsolete FF4 FF4_STATE lorebook entry');
    }
}

// SCENE_STATE — cleanup only: remove any leftover lorebook entry from previous versions
function cleanupSceneStateEntry(data) {
    const entries = getEntries(data);
    const entry = Object.values(entries).find(e => e?.comment === 'FF4 SCENE_STATE');
    if (entry) {
        delete entries[entry.uid];
        log('Removed obsolete FF4 SCENE_STATE lorebook entry');
    }
}

// ============================================================================
// VIR ROSTER (always-on compact reference of all known chars)
// ============================================================================
function buildRosterContent(data) {
    const chars = characterEntries(data);
    if (!chars.length) return '';
    const lines = ['[VIR_ROSTER]'];
    for (const [, entry] of chars) {
        const name = characterEntryName(entry);
        if (!name) continue;
        const vir = entryVir(entry);
        const id = [vir.species, vir.source].filter(Boolean).join('/');
        const hairBrief = vir.hair ? String(vir.hair).split(',')[0].slice(0, 40) : '';
        lines.push(`- ${name}${id ? `: ${id}` : ''}${hairBrief ? `; ${hairBrief}` : ''}`);
    }
    lines.push('USE: put a long-absent name in recall to bring them back.');
    // 6.18.0: the last words before the reply. Deep in a long chat the model copies its own book-English replies; the
    // sample lines of the people on scene, read last, are what it copies instead.
    const talk = buildTalkNowLines(data, chars);
    if (talk.length) lines.push(...talk);
    lines.push('[/VIR_ROSTER]');
    return lines.join('\n');
}
function buildTalkNowLines(data, chars) {
    const people = [];
    for (const [, entry] of chars) {
        const name = characterEntryName(entry);
        if (!name || isPlayerName(name) || entry.constant === false || entry.disable) continue;
        const voice = compactValue(virExtract(entryVir(entry)).voice || '');
        if (!voiceHasStyle(voice)) continue;
        const sample = (voice.match(/\bsample\s*:\s*(.+)$/i) || [])[1];
        if (!sample) continue;
        const type = ((voice.match(/\btype\s*:\s*([^;]+)/i) || [])[1] || '').trim();
        // The marks are each person's own: a western neighbour copied a "~" from a shared list of marks.
        const marks = ((voice.match(/\bmarks\s*:\s*([^;]+)/i) || [])[1] || '').trim();
        const tag = [type, marks ? `marks: ${marks}` : ''].filter(Boolean).join('; ');
        people.push(`- ${name}${tag ? ` (${tag})` : ''}: ${sample.trim()}`);
    }
    if (!people.length) return [];
    let tone = '';
    try { const se = findSceneEntry(data); tone = se ? String(parseSceneEntry(se.content || '').tone || '') : ''; } catch { tone = ''; }
    return [
        `TALK NOW${tone ? ` (TONE: ${tone})` : ''}: in this reply each NPC talks like their own lines below, played up: short, loud, the feeling said out loud, and one of their own marks on the page in almost every spoken line. A pet word on a plain sentence is not enough; nobody sounds like a book, like each other, or like the reply before.`,
        ...people.slice(0, 5),
    ];
}
function findRosterEntry(data) {
    return Object.values(getEntries(data)).find(e => e?.comment === 'FF4 VIR Roster');
}
function rebuildRosterEntry(data) {
    const entries = getEntries(data);
    let entry = findRosterEntry(data);
    const content = buildRosterContent(data);
    if (!entry) {
        if (!content) return null;
        const uid = nextUid(data);
        // preventRecursion: the roster is constant=true and lists every known
        // character name. Without preventRecursion, its content would cascade-
        // trigger every character VIR entry on every turn — destroying the
        // tier/selective system. excludeRecursion is belt-and-braces (nothing
        // should ever trigger an always-on entry).
        entry = enforceVirRecursionFlags(makeEntry({ uid, key: ['VIR_ROSTER'], comment: 'FF4 VIR Roster', content, constant: true, order: 43, depth: 0, position: 4, excludeRecursion: true, preventRecursion: true }));
        entries[uid] = entry;
    } else if (content) {
        entry.content = content;
        // At depth with the other VIR entries: a roster change near the top of the prompt would
        // invalidate the provider's prompt cache for the whole request.
        // 6.18.0: depth 0, after the newest message and the preset's last check: the TALK NOW lines are read last.
        entry.position = 4; entry.depth = 0;
        // Force-apply recursion flags on rebuild — rosters from pre-fix
        // versions lacked them and were cascade-triggering every char entry.
        enforceVirRecursionFlags(entry);
    } else {
        delete entries[entry.uid];
    }
    return entry;
}

// ============================================================================
// VIR SCENE (always-on room lock + live positions + continuity facts)
// The packet's scene, states[] and recall facts used to be discarded after
// every turn, and the VIR fence is stripped from the saved message, so the
// model never saw them again: rooms were re-invented per pic and positions,
// coverage and aftermath reset every reply. This entry is where they now live.
// ============================================================================
function findSceneEntry(data) {
    return Object.values(getEntries(data)).find(e => e?.comment === SCENE_ENTRY_COMMENT);
}

function parseSceneEntry(content) {
    const scene = { tone: '', location: '', date: '', time: '', setting: '', props: '', light: '', shot: '', positions: {}, stacks: {}, aftermath: {}, facts: [] };
    const m = String(content || '').match(/\[VIR SCENE\]([\s\S]*?)\[\/VIR SCENE\]/);
    if (!m) return scene;
    for (const line of m[1].split('\n')) {
        const t = line.trim();
        const idx = t.indexOf(':');
        if (idx < 1) continue;
        const k = t.slice(0, idx).trim();
        const v = t.slice(idx + 1).trim();
        if (!v) continue;
        if (k === 'LOCATION') scene.location = v;
        else if (k === 'TONE') scene.tone = v;
        else if (k === 'DATE') scene.date = v;
        else if (k === 'TIME') scene.time = v;
        else if (k === 'SETTING') scene.setting = v;
        else if (k === 'PROPS') scene.props = v;
        else if (k === 'LIGHT') scene.light = v;
        else if (k === 'LAST_SHOT') scene.shot = v;
        else if (k.startsWith('POSITION ')) scene.positions[k.slice(9).trim()] = v;
        else if (k.startsWith('STACK ')) scene.stacks[k.slice(6).trim()] = v;
        else if (k.startsWith('AFTERMATH ')) scene.aftermath[k.slice(10).trim()] = parseInt(v, 10) || 0;
        else if (k === 'FACT') scene.facts.push(v);
    }
    return scene;
}

function renderSceneEntry(scene) {
    const rows = [];
    if (scene.location) rows.push(`LOCATION: ${scene.location}`);
    if (scene.date) rows.push(`DATE: ${scene.date}`);       // 6.16.0: the story date, from the packet or the reply header
    if (scene.time) rows.push(`TIME: ${scene.time}`);
    if (scene.setting) rows.push(`SETTING: ${scene.setting}`);
    // Notable movable objects and where they are; they move only through
    // story actions, so pictures keep drawing them in the same place.
    if (scene.props) rows.push(`PROPS: ${scene.props}`);
    // One stored light source, so the oven glow does not turn into window
    // daylight between two pictures of the same minute.
    if (scene.light) rows.push(`LIGHT: ${scene.light}`);
    // Pic tags never reach chat history, so the model could not see which
    // camera it used last and repeated the same side shot every turn.
    if (scene.shot) rows.push(`LAST_SHOT: ${scene.shot}`);
    for (const [name, pos] of Object.entries(scene.positions)) rows.push(`POSITION ${name}: ${pos}`);
    // Who is on top of whom decides the act term in the next pic.
    for (const [name, stack] of Object.entries(scene.stacks || {})) rows.push(`STACK ${name}: ${stack}`);
    for (const [name, turns] of Object.entries(scene.aftermath)) if (turns > 0) rows.push(`AFTERMATH ${name}: ${turns}`);
    for (const fact of scene.facts) rows.push(`FACT: ${fact}`);
    if (!rows.length) return '';
    // 6.17.0: the story's tone, set once from the card. Every card was told in the same dry voice; the row is for the
    // narration and the spoken lines only, a picture prompt never takes mood words.
    if (scene.tone) rows.unshift(`TONE: ${scene.tone}`);
    else rows.unshift(`TONE_NEEDED: this story has no tone yet. In THIS reply's VIR send "tone" inside "scene": one line from the card's genre and first message, "<genre>: <the two or three feelings that drive it>; <how the telling sits: close and bodily / light and quick / slow and dread-filled>".`);
    return [
        '[VIR SCENE]',
        'USE: TONE = the story\'s feel, kept in narration and spoken lines, never in a <pic>; SETTING = current room and layout, copied into every pic; PROPS = objects at their stored places; LIGHT = light source copied into every pic; POSITION/STACK = live placement; LAST_SHOT = previous camera; FACT = open continuity.',
        ...rows,
        '[/VIR SCENE]',
    ].join('\n');
}

function sameLocation(a, b) {
    const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    return norm(a) === norm(b);
}

const SECRET_FACT_MAX = 6;
/** The new fact list, plus the old SECRET rows it left out; a "REVEALED Name: ..." row ends that person's matching secret. */
function keepSecretFacts(oldFacts, newFacts) {
    const words = (s) => new Set(String(s || '').toLowerCase().replace(/^\s*(?:secret|revealed)\b/, '').match(/[a-z0-9']{3,}/g) || []);
    const owner = (s) => (String(s || '').match(/^\s*(?:secret|revealed)\s+([^(:]+?)\s*(?:\(|:)/i) || ['', ''])[1].trim().toLowerCase();
    const isSecret = (s) => /^\s*secret\b/i.test(String(s || ''));
    const overlap = (a, b) => { const A = words(a), B = words(b); let hit = 0; for (const w of A) if (B.has(w)) hit++; return A.size ? hit / A.size : 0; };
    const revealed = newFacts.filter(f => /^\s*revealed\b/i.test(String(f || '')));
    const carried = (oldFacts || []).filter(isSecret).filter(old => {
        if (newFacts.some(f => isSecret(f) && overlap(old, f) >= 0.6)) return false;          // repeated (or reworded) in the new list
        const mine = (oldFacts || []).filter(o => isSecret(o) && owner(o) === owner(old));
        return !revealed.some(r => owner(r) === owner(old) && (mine.length === 1 || overlap(old, r) >= 0.4));
    });
    const out = [...carried, ...newFacts];
    const secrets = out.filter(isSecret);
    const drop = new Set(secrets.slice(0, Math.max(0, secrets.length - SECRET_FACT_MAX)));    // oldest out
    return out.filter(f => !drop.has(f));
}

/**
 * Fold this packet's scene, states[] and recall facts into the Scene entry.
 * Idempotent: re-processing the same packet (swipe, refresh) gives the same
 * result, so nothing here counts down per call.
 */
function updateSceneEntry(data, sync, facts = []) {
    const entries = getEntries(data);
    let entry = findSceneEntry(data);
    const scene = parseSceneEntry(entry?.content);
    const src = sync?.scene || {};
    const clean = (v) => {
        const t = compactValue(v);
        return t && !VIR_NIL_RE.test(t) ? t : '';
    };

    // 6.17.0: the story's tone stays through every room and day until a packet sends another one.
    const tone = clean(src.tone);
    if (tone) scene.tone = tone.length > 220 ? tone.slice(0, 220).replace(/\s+\S*$/, '') : tone;
    const location = clean(src.location);
    const moved = Boolean(location && scene.location && !sameLocation(location, scene.location));
    if (location) scene.location = location;
    const shot = clean(src.shot);
    if (shot) scene.shot = shot.replace(/s*(pick a different camera next)$/i, '');
    const time = clean(src.time);
    // 6.16.0: the story date. A packet whose date is five hours or more after the stored moment is a time jump: where
    // everyone stood, who lay on whom and the aftermath counters belong to the old scene and go unless this packet
    // sends them again, and the room may be described anew even in fewer words.
    const date = storyDayNumber(clean(src.date)) != null ? clean(src.date) : '';
    const elapsed = date && scene.date ? storyElapsed(scene.date, scene.time, date, time || scene.time) : null;
    const jumped = elapsed != null && elapsed >= STORY_JUMP_MINUTES;
    if (date) scene.date = date;
    if (time) scene.time = time;
    if (jumped && !moved) {
        scene.positions = {};
        scene.stacks = {};
        scene.aftermath = {};
    }

    const setting = clean(src.setting);
    const props = clean(src.props);
    if (moved) {
        // New room: its description and everyone's placement start fresh.
        scene.setting = setting;
        scene.props = props;
        scene.positions = {};
        scene.stacks = {};
    } else if (setting) {
        // Same room: a looser restatement must not replace the locked wording,
        // or the background drifts one paraphrase at a time.
        const locked = new Set(pieceTokens(scene.setting));
        const isRestatement = !jumped && scene.setting && pieceTokens(setting).every(t => locked.has(t));
        if (!isRestatement) scene.setting = setting;
    }
    if (!moved && props) scene.props = props;
    const light = clean(src.light);
    if (moved) scene.light = light; else if (light) scene.light = light;

    const states = Array.isArray(sync?.states) ? sync.states : [];
    const reported = new Set();
    for (const st of states) {
        const name = canonicalizeName(st?.name || '').canonical;
        if (!name) continue;
        reported.add(name.toLowerCase());
        const pos = clean(st.position);
        if (pos) scene.positions[name] = pos;
        const stack = clean(st.stack || st.stacking || st.on_top);
        if (stack) (scene.stacks = scene.stacks || {})[name] = stack;
        const turns = Number(st.aftermath);
        if (Number.isFinite(turns)) scene.aftermath[name] = Math.max(0, Math.round(turns));
    }

    // Anyone who has left the scene loses their placement and aftermath row.
    const activeRaw = src.active;
    const active = typeof activeRaw === 'string' ? activeRaw.split(/\s*,\s*/).filter(Boolean)
        : Array.isArray(activeRaw) ? activeRaw : [];
    if (active.length) {
        const present = new Set(active.map(n => canonicalizeName(n).canonical.toLowerCase()));
        for (const name of Object.keys(scene.positions)) {
            if (!present.has(name.toLowerCase())) delete scene.positions[name];
        }
        for (const name of Object.keys(scene.stacks || {})) {
            if (!present.has(name.toLowerCase())) delete scene.stacks[name];
        }
        for (const name of Object.keys(scene.aftermath)) {
            if (!present.has(name.toLowerCase()) && !reported.has(name.toLowerCase())) delete scene.aftermath[name];
        }
    }
    for (const name of Object.keys(scene.aftermath)) if (!scene.aftermath[name]) delete scene.aftermath[name];

    // Facts: a fresh list replaces the old; an omitted one keeps it.
    // 6.16.0: except SECRET rows (what happened to an NPC during a time jump that the player does not know). A model
    // that forgets to repeat one in a new list must not lose it: it stays until the list carries it as REVEALED.
    if (facts.length) scene.facts = keepSecretFacts(scene.facts, facts);

    const content = renderSceneEntry(scene);
    if (!entry) {
        if (!content) return null;
        const uid = nextUid(data);
        // Placed with the ACTIVE-tier character cards so it sits beside the
        // people it describes. preventRecursion: its names must not cascade-
        // trigger offscreen character entries.
        entry = enforceVirRecursionFlags(makeEntry({
            uid, key: ['VIR_SCENE'], comment: SCENE_ENTRY_COMMENT, content, constant: true,
            order: TIER.ACTIVE.order + 1, depth: TIER.ACTIVE.depth, position: 4,
            excludeRecursion: true, preventRecursion: true,
        }));
        entries[uid] = entry;
    } else if (content) {
        entry.content = content;
        entry.constant = true;
        entry.disable = false;
        enforceVirRecursionFlags(entry);
    }
    return entry;
}

// ============================================================================
// VIR RULES + RECOVERY entries — v6 §3.2
// Section 3.2 of the v6 plan moved the contract + parse-miss reminder out of
// ephemeral setExtensionPrompt slots and into actual lorebook entries:
//   • "FF4 VIR Rules"    — constant=true, no keywords, contains the contract
//                           (rules + budget + template-mode block). Always
//                           injected by ST's native engine.
//   • "FF4 VIR Recovery" — constant=true only when escalated (parse miss),
//                           constant=false otherwise. Holds the high-priority
//                           reminder. Acts as a one-turn escalation primer.
//
// Why the change: prior versions used setExtensionPrompt for both, which the
// user could not see/edit/disable from ST's lorebook UI. Now both are
// regular entries — user can verify they exist, tweak content if needed,
// and they survive ST restarts because they're persisted in the world file.
//
// setExtensionPrompt is kept as a redundant safety net (zero-cost when the
// content is identical to the lorebook entry — ST de-duplicates). v6.1 may
// remove the setExtensionPrompt path entirely once this design has bedded in.
// ============================================================================
const RULES_ENTRY_COMMENT = 'FF4 VIR Rules';
const RECOVERY_ENTRY_COMMENT = 'FF4 VIR Recovery';
const SCENE_ENTRY_COMMENT = 'FF4 VIR Scene';
const RULES_ORDER = 50;
const RECOVERY_ORDER = 90;

function ensureSchemaEntry(data) {
    // v6 — repurposed: maintain (not remove) the "FF4 VIR Rules" lorebook
    // entry with the current contract content. Called from ensureWorldLoaded
    // and processSyncPacket so it stays in sync with template-mode changes.
    const entries = getEntries(data);
    let entry = Object.values(entries).find(e => e?.comment === RULES_ENTRY_COMMENT);
    const mode = resolveTemplateMode(getEffectiveTemplate());
    const content = `${VIR_CONTRACT}\n\n${buildVirBudgetBlock()}\n\n${buildTemplateModeBlock(mode)}`;
    if (!settings().rulesEntry) {
        // Disabled, not deleted, so flipping the toggle restores it intact.
        if (entry && !entry.disable) {
            entry.disable = true;
            entry.constant = false;
            log(`Disabled ${RULES_ENTRY_COMMENT}: the preset carries its own VIR schema`);
        }
        return entry || null;
    }
    if (!entry) {
        const uid = nextUid(data);
        entry = enforceVirRecursionFlags(makeEntry({
            uid,
            key: [],
            comment: RULES_ENTRY_COMMENT,
            content,
            constant: true,
            order: RULES_ORDER,
            depth: VIR_CONTRACT_DEPTH,
            position: 0,
            excludeRecursion: true,
            preventRecursion: true,
        }));
        entries[uid] = entry;
        log(`Created lorebook entry: ${RULES_ENTRY_COMMENT}`);
    } else {
        // Update content if template mode (and therefore the budget/mode block) changed.
        if (entry.content !== content) entry.content = content;
        entry.constant = true;
        entry.order = RULES_ORDER;
        entry.depth = VIR_CONTRACT_DEPTH;
        entry.disable = false;
        enforceVirRecursionFlags(entry);
    }
    return entry;
}

function ensureRecoveryEntry(data) {
    // Recovery entry: constant=true ONLY when the AI has been missing the
    // vir packet (priority escalation). Otherwise constant=false so it
    // doesn't bloat the context unnecessarily.
    const entries = getEntries(data);
    let entry = Object.values(entries).find(e => e?.comment === RECOVERY_ENTRY_COMMENT);
    const escalated = (settings().consecutiveMisses || 0) > 0;
    const content = buildPriorityReminder();
    if (!entry) {
        const uid = nextUid(data);
        entry = enforceVirRecursionFlags(makeEntry({
            uid,
            // Keyword fallback — even when not escalated, if the AI happens to
            // discuss "vir" or "visual identity" we want this reminder to fire.
            key: ['vir', 'visual identity', 'character sheet'],
            comment: RECOVERY_ENTRY_COMMENT,
            content,
            constant: escalated,
            order: RECOVERY_ORDER,
            depth: VIR_PRIORITY_DEPTH,
            position: 4,
            excludeRecursion: true,
            preventRecursion: true,
        }));
        entries[uid] = entry;
        log(`Created lorebook entry: ${RECOVERY_ENTRY_COMMENT}`);
    } else {
        if (entry.content !== content) entry.content = content;
        entry.constant = escalated;
        entry.order = RECOVERY_ORDER;
        entry.depth = VIR_PRIORITY_DEPTH;
        // At depth, not at the top: its text changes with the miss count and would break the prompt cache.
        entry.position = 4;
        entry.disable = false;
        enforceVirRecursionFlags(entry);
    }
    return entry;
}

// Write the recovery entry's current state to the lorebook when it changed.
// Called right after the miss counter moves (a miss, a reset, or "Remind AI"),
// because the packet sync runs before the counter changes and so always
// wrote the previous turn's state.
async function syncRecoveryEntry() {
    if (isVirDisabledForChat()) return false;
    const worldName = currentWorldName();
    if (!worldName) return false;
    try {
        const data = await loadWorldInfo(worldName);
        if (!data) return false;
        const before = Object.values(getEntries(data)).find(e => e?.comment === RECOVERY_ENTRY_COMMENT);
        const snapshot = before ? `${before.constant}|${before.content}` : '';
        const entry = ensureRecoveryEntry(data);
        if (`${entry.constant}|${entry.content}` === snapshot) return false;
        await saveWorldInfo(worldName, data, true);
        await updateWorldInfoList();
        return true;
    } catch (e) {
        warn('recovery entry sync failed:', e);
        return false;
    }
}

// ============================================================================
// PACKET PARSING — code-fence-aware, truncation-tolerant
// ============================================================================
function maskCodeFences(text) {
    return text.replace(/```\w*[\s\S]*?```/g, m => ' '.repeat(m.length));
}
function findOrphanSyncBlocks(text) {
    if (!text) return [];
    const results = [];
    let cursor = 0;
    // Accept schema 1, 2, OR 3 (flat shape introduced in v5.0.0).
    const OPEN_RE = /\{\s*"schema"\s*:\s*[123]\s*,/g;
    while (true) {
        OPEN_RE.lastIndex = cursor;
        const open = OPEN_RE.exec(text);
        if (!open) break;
        const start = open.index;
        let depth = 0, inStr = false, escape = false, end = -1;
        for (let j = start; j < text.length; j++) {
            const ch = text[j];
            if (escape) { escape = false; continue; }
            if (ch === '\\') { escape = true; continue; }
            if (ch === '"') { inStr = !inStr; continue; }
            if (inStr) continue;
            if (ch === '{') depth++;
            else if (ch === '}') { depth--; if (depth === 0) { end = j + 1; break; } }
        }
        if (end === -1) break;
        const blob = text.slice(start, end);
        // Schema 1/2 markers: new_characters / vir_delta / scene_state / char_state
        // Schema 3 markers: characters (array) / states (array) / scene / recall
        if (/"(?:new_characters|vir_delta|scene_state|char_state|characters|states|scene|recall)"/.test(blob)) {
            results.push({ start, end, text: blob });
        }
        cursor = end;
    }
    return results;
}
function decodeEntities(text) {
    return String(text || '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
}
function extractPackets(text) {
    const packets = [];
    const seen = new Set();
    const addPacket = (raw, body) => {
        const bodyTrim = body.replace(/^```(?:json|vir)?\s*/i, '').replace(/```$/i, '').trim();
        const sig = hashString(bodyTrim);
        if (seen.has(sig)) return;
        seen.add(sig);
        packets.push({ raw, body: bodyTrim, sig });
    };
    // Primary: ```vir code fence
    SYNC_RE_FENCE.lastIndex = 0;
    let m;
    while ((m = SYNC_RE_FENCE.exec(text)) !== null) addPacket(m[0], m[1]);
    // Truncated ```vir without closing fence
    if (!packets.length) {
        const openMatch = text.match(/```vir\b\s*\n?([\s\S]+)$/i);
        if (openMatch && openMatch[1].includes('"schema"')) addPacket(openMatch[0], openMatch[1]);
    }
    // Legacy <vir_sync> XML
    SYNC_RE_XML.lastIndex = 0;
    while ((m = SYNC_RE_XML.exec(text)) !== null) addPacket(m[0], m[1]);
    // HTML-encoded
    if (!packets.length) {
        const decoded = decodeEntities(text);
        SYNC_RE_XML.lastIndex = 0;
        while ((m = SYNC_RE_XML.exec(decoded)) !== null) addPacket(m[0], m[1]);
    }
    // Orphan JSON via brace walker (tail only)
    if (!packets.length) {
        const tail = text.length > TAIL_SCAN_CHARS ? text.slice(-TAIL_SCAN_CHARS) : text;
        for (const blob of findOrphanSyncBlocks(tail)) addPacket(blob.text, blob.text);
    }
    return packets;
}
// Robust 4-pass JSON parser, ported from RPG HUD's robustJsonParse.
// Recovers from common AI emission errors:
//   Pass 1: strict JSON.parse
//   Pass 2: strip block comments, line comments, trailing commas
//   Pass 3: escape literal newlines inside string values
//   Pass 4: truncate at last balanced brace
// Only throws if all 4 passes fail.
function robustJsonParse(rawContent) {
    let attempts = 0;
    let lastErr = null;

    // Strip ```json / ```vir wrapper if AI mistakenly nested code fences
    let content = String(rawContent || '').replace(/^```(?:json|vir)?\s*\n?/i, '').replace(/\n?```\s*$/i, '').trim();

    // Pass 1 — strict
    try {
        attempts++;
        return { data: JSON.parse(content), recovered: false, repairAttempts: attempts };
    } catch (e) { lastErr = e; }

    // Pass 2 — strip comments + trailing commas
    try {
        attempts++;
        const cleaned = content
            .replace(/\/\*[\s\S]*?\*\//g, '')          // /* block comments */
            .replace(/(^|[^:\\])\/\/[^\n\r]*/g, '$1')  // // line comments (preserve http://)
            .replace(/,\s*([\}\]])/g, '$1');            // trailing commas
        return { data: JSON.parse(cleaned), recovered: true, repairAttempts: attempts };
    } catch (e) { lastErr = e; }

    // Pass 3 — escape literal newlines inside string values + previous fixes
    try {
        attempts++;
        const repaired = content
            .replace(/\/\*[\s\S]*?\*\//g, '')
            .replace(/(^|[^:\\])\/\/[^\n\r]*/g, '$1')
            .replace(/,\s*([\}\]])/g, '$1')
            .replace(/(?<="[^"\n]*)\n(?=[^"\n]*")/g, '\\n');
        return { data: JSON.parse(repaired), recovered: true, repairAttempts: attempts };
    } catch (e) { lastErr = e; }

    // Pass 3b — drop a closing bracket or brace that has no matching opener
    // (glm-latest wrote "bonds":{...}],"step":4 — a stray ] after the object).
    try {
        attempts++;
        const cleaned = content
            .replace(/\/\*[\s\S]*?\*\//g, '')
            .replace(/(^|[^:\\])\/\/[^\n\r]*/g, '$1')
            .replace(/,\s*([\}\]])/g, '$1');
        const stack = []; let out = ''; let inStr = false, escape = false;
        for (let i = 0; i < cleaned.length; i++) {
            const ch = cleaned[i];
            if (inStr) { out += ch; if (escape) escape = false; else if (ch === '\\') escape = true; else if (ch === '"') inStr = false; continue; }
            if (ch === '"') { inStr = true; out += ch; continue; }
            if (ch === '{' || ch === '[') { stack.push(ch); out += ch; continue; }
            if (ch === '}' || ch === ']') {
                const want = ch === '}' ? '{' : '[';
                if (stack[stack.length - 1] === want) { stack.pop(); out += ch; }
                // else: unmatched closer, dropped
                continue;
            }
            out += ch;
        }
        while (stack.length) out += stack.pop() === '{' ? '}' : ']';
        return { data: JSON.parse(out), recovered: true, repairAttempts: attempts };
    } catch (e) { lastErr = e; }

    // Pass 4 — truncate at first balanced brace where depth returns to 0
    // (handles "extra closing brace mid-stream" case: stops at first `}` that
    // closes the outer object, ignoring any garbage that follows).
    try {
        attempts++;
        const cleaned = content
            .replace(/\/\*[\s\S]*?\*\//g, '')
            .replace(/(^|[^:\\])\/\/[^\n\r]*/g, '$1')
            .replace(/,\s*([\}\]])/g, '$1');
        let depth = 0, inStr = false, escape = false, firstBalanced = -1;
        for (let i = 0; i < cleaned.length; i++) {
            const ch = cleaned[i];
            if (escape) { escape = false; continue; }
            if (ch === '\\') { escape = true; continue; }
            if (ch === '"') { inStr = !inStr; continue; }
            if (inStr) continue;
            if (ch === '{') depth++;
            else if (ch === '}') {
                depth--;
                if (depth === 0) { firstBalanced = i; break; }  // first close of outer
                if (depth < 0) break;  // unbalanced — bail
            }
        }
        if (firstBalanced > 0) {
            const truncated = cleaned.slice(0, firstBalanced + 1);
            return { data: JSON.parse(truncated), recovered: true, repairAttempts: attempts };
        }
    } catch (e) { lastErr = e; }

    // Pass 5 (6.11.0) — a name list that looped, then the same closers as pass 3b.
    try {
        attempts++;
        const fixed = repairNameList(content).replace(/,\s*([\}\]])/g, '$1');
        if (fixed !== content) {
            try { return { data: JSON.parse(fixed), recovered: true, repairAttempts: attempts }; } catch { /* try closing it */ }
            return { data: JSON.parse(closeOpenJson(fixed)), recovered: true, repairAttempts: attempts };
        }
    } catch (e) { lastErr = e; }

    // Pass 6 (6.11.0) — keep the whole objects of "characters" (and "states") when the rest stays unreadable.
    try {
        attempts++;
        const chars = salvageArrayObjects(content, 'characters').filter(c => c && typeof c === 'object' && c.name);
        if (chars.length) {
            const data = { schema: Number((content.match(/"schema"\s*:\s*(\d+)/) || [])[1]) || 3, characters: chars, salvaged: true };
            const states = salvageArrayObjects(content, 'states').filter(s => s && typeof s === 'object');
            if (states.length) data.states = states;
            return { data, recovered: true, repairAttempts: attempts };
        }
    } catch (e) { lastErr = e; }

    throw lastErr || new Error('JSON parse failed after 6 repair passes');
}
// GLM wrote "active":"Etwin,Aria,Hana Suzuki,Hana Suzuki,…(51 times)…,H1,"shot":"…" in a five-person first reply: the list
// looped and never closed, so its "closing" quote is really the next key's opening quote, and the whole packet (five
// complete character objects before it) was dropped. Names are deduped, the broken last fragment of a looped list is
// dropped, the next key gets its quote back; a list still open at the end of the text is closed.
function repairNameList(text) {
    const clean = (list, cut) => {
        const items = String(list || '').split(',').map(x => x.trim()).filter(Boolean);
        const looped = new Set(items.map(x => x.toLowerCase())).size < items.length;
        if (cut && looped) items.pop();
        const seen = new Set(); const out = [];
        for (const it of items) {
            const k = it.toLowerCase();
            if (seen.has(k)) continue;
            seen.add(k); out.push(it);
            if (out.length >= 12) break;
        }
        return out.join(',');
    };
    return String(text || '')
        .replace(/"active"\s*:\s*"([^"]*)"(\s*)([A-Za-z_]+"\s*:)?/g, (m, list, ws, nextKey) =>
            nextKey ? `"active":"${clean(list, true)}","${nextKey}` : `"active":"${clean(list, false)}"${ws}`)
        .replace(/"active"\s*:\s*"([^"]*)$/, (m, list) => `"active":"${clean(list, true)}"`);
}
// Appends the closers a cut-off packet lacks; a closer without an opener is dropped (the loop of pass 3b).
function closeOpenJson(text) {
    const stack = []; let out = ''; let inStr = false, escape = false;
    for (const ch of String(text || '')) {
        if (inStr) { out += ch; if (escape) escape = false; else if (ch === '\\') escape = true; else if (ch === '"') inStr = false; continue; }
        if (ch === '"') { inStr = true; out += ch; continue; }
        if (ch === '{' || ch === '[') { stack.push(ch); out += ch; continue; }
        if (ch === '}' || ch === ']') {
            if (stack[stack.length - 1] === (ch === '}' ? '{' : '[')) { stack.pop(); out += ch; }
            continue;
        }
        out += ch;
    }
    if (inStr) out += '"';
    out = out.replace(/[,:]\s*$/, m => (m.trim() === ':' ? ':null' : ''));
    while (stack.length) out += stack.pop() === '{' ? '}' : ']';
    return out;
}
// Each complete {...} of a top-level array, parsed on its own; a broken object is skipped.
function salvageArrayObjects(text, key) {
    const src = String(text || '');
    const m = new RegExp('"' + key + '"\\s*:\\s*\\[').exec(src);
    if (!m) return [];
    const out = [];
    let depth = 0, inStr = false, escape = false, start = -1;
    for (let i = m.index + m[0].length; i < src.length; i++) {
        const ch = src[i];
        if (inStr) { if (escape) escape = false; else if (ch === '\\') escape = true; else if (ch === '"') inStr = false; continue; }
        if (ch === '"') { inStr = true; continue; }
        if (ch === '{') { if (depth === 0) start = i; depth++; continue; }
        if (ch === '}') {
            depth--;
            if (depth < 0) break;
            if (depth === 0 && start >= 0) {
                try { out.push(JSON.parse(src.slice(start, i + 1))); } catch { /* skip a broken object */ }
                start = -1;
            }
            continue;
        }
        if (ch === ']' && depth === 0) break;
    }
    return out;
}

function parsePacket(packet) {
    const raw = typeof packet === 'string' ? packet : packet?.body;
    const result = robustJsonParse(raw);
    const data = result.data;
    if (!data || typeof data !== 'object') throw new Error('Packet is not an object');
    if (data.schema !== 1 && data.schema !== 2 && data.schema !== 3) throw new Error(`Unsupported schema: ${data.schema}`);
    if (result.recovered) log(`JSON recovered via pass ${result.repairAttempts}`);
    return data;
}

function parseRefreshCharacterBlock(block, fallbackName = '') {
    const text = String(block || '').trim();
    if (!text) return null;
    const activeMatch = text.match(/\[ACTIVE VIR:\s*([^\]]+)\]/i);
    if (activeMatch) {
        const vir = parseActiveVir(text);
        if (Object.keys(vir).length) {
            return { name: activeMatch[1].trim() || fallbackName, vir };
        }
    }
    const lockedMatch = text.match(/\[LOCKED VISUAL CARD:\s*([^\]]+)\]/i);
    if (lockedMatch) {
        const vir = parseCardLines(text);
        if (Object.keys(vir).length) {
            return { name: lockedMatch[1].trim() || fallbackName, vir };
        }
    }
    return null;
}

/**
 * Convert flat schema-3 character object (AI emission) into nested VIR format
 * (lorebook storage). Splits semicolon strings into arrays, builds voice_lock
 * from flat voice_* fields, maps short flat names to canonical VIR field names.
 */
const NUDE_OUTFIT = 'completely nude';
const BARE_OUTFIT_RE = /^\s*(?:nothing|nothing at all|nude|naked|fully nude|completely nude|fully naked|completely naked|no clothes)\s*\.?\s*$/i;
function flatCharToNested(flat) {
    if (!flat || typeof flat !== 'object') return {};
    const vir = { ...flat };
    // outfit/underwear/accessories/equipment: string → array
    const splitSemicolon = (s) => String(s || '').split(/\s*;\s*/).filter(Boolean);
    // 6.12.0: the presets say "last garment off = outfit exactly nothing". "nothing" used to count as an empty value:
    // the outfit list became empty, the wears line was "not stored", and the picture fill or the model dressed the
    // naked person again (Neha chat, 2026-11-21: Vikram naked in the prose, "wears dark blue jeans" in the pictures).
    // An outfit that is only a bare word is stored as the nude marker buildPicWearLine already understands.
    const outfitText = Array.isArray(vir.outfit) ? vir.outfit.map(x => String(x ?? '').trim()).filter(Boolean).join('; ') : vir.outfit;
    if (typeof outfitText === 'string' && BARE_OUTFIT_RE.test(outfitText)) {
        vir.outfit = [NUDE_OUTFIT];
        if (vir.underwear === undefined || (typeof vir.underwear === 'string' && (!vir.underwear.trim() || VIR_NIL_RE.test(vir.underwear)))) vir.underwear = [];
    }
    if (typeof vir.outfit === 'string') vir.outfit = splitSemicolon(vir.outfit);
    if (typeof vir.underwear === 'string') vir.underwear = splitSemicolon(vir.underwear);
    if (typeof vir.accessories === 'string') vir.accessories = splitSemicolon(vir.accessories);
    if (typeof vir.equipment === 'string') vir.equipment = splitSemicolon(vir.equipment);
    if (typeof vir.removed === 'string') vir.removed = splitSemicolon(vir.removed).filter(r => !VIR_NIL_RE.test(r));
    // Build voice_lock from flat voice_* fields
    const voice_lock = {};
    if (vir.voice_gender) voice_lock.gender = vir.voice_gender;
    if (vir.voice_vocab) voice_lock.vocab_tier = vir.voice_vocab;
    if (vir.voice_profanity) voice_lock.profanity = vir.voice_profanity;
    if (vir.voice_formality) voice_lock.formality = vir.voice_formality;
    if (vir.voice_signature) voice_lock.signature_phrases = splitSemicolon(vir.voice_signature);
    if (vir.voice_color) voice_lock.dialogue_color = vir.voice_color;
    if (Object.keys(voice_lock).length) vir.voice_lock = voice_lock;
    delete vir.voice_gender; delete vir.voice_vocab; delete vir.voice_profanity;
    delete vir.voice_formality; delete vir.voice_signature; delete vir.voice_color;
    // Map flat short names → canonical VIR field names
    if (vir.age !== undefined && vir.age_appearance === undefined) { vir.age_appearance = vir.age; delete vir.age; }
    if (vir.face !== undefined && vir.face_features === undefined) { vir.face_features = vir.face; delete vir.face; }
    if (vir.brows !== undefined && vir.brow_lash === undefined) { vir.brow_lash = vir.brows; delete vir.brows; }
    if (vir.lips !== undefined && vir.lips_teeth === undefined) { vir.lips_teeth = vir.lips; delete vir.lips; }
    if (vir.skin !== undefined && vir.skin_fur_scales === undefined) { vir.skin_fur_scales = vir.skin; delete vir.skin; }
    if (vir.hands !== undefined && vir.hands_feet === undefined) { vir.hands_feet = vir.hands; delete vir.hands; }
    // voice is the speech-style row; legacy POSTURE_VOICE cards keep their own key.
    for (const alt of ['voice_style', 'speech_style', 'speech']) { if (vir[alt] !== undefined) { if (vir.voice === undefined) vir.voice = vir[alt]; delete vir[alt]; } }
    for (const alt of ['feeling', 'emotion']) { if (vir[alt] !== undefined) { if (vir.mood === undefined) vir.mood = vir[alt]; delete vir[alt]; } }
    if (vir.relationships !== undefined) { if (vir.bonds === undefined) vir.bonds = vir.relationships; delete vir.relationships; }
    if (vir.bonds !== undefined && (typeof vir.bonds !== 'object' || Array.isArray(vir.bonds) || !vir.bonds)) {
        vir.bonds = Object.fromEntries(bondEntries(vir.bonds));
    }
    // A nested object ({"colour":"brown","length":"long"}) rendered as
    // "[object Object] eyes" and "colour: brown, length: long" in PIC_LOOK.
    // Only bonds and voice_lock are objects by design.
    for (const [key, val] of Object.entries(vir)) {
        if (key === 'bonds' || key === 'voice_lock' || key === 'identity_change' || !val || typeof val !== 'object' || Array.isArray(val)) continue;
        vir[key] = Object.values(val).map(x => (x && typeof x === 'object') ? textValue(x) : String(x ?? '').trim()).filter(x => x && !VIR_NIL_RE.test(x)).join(', ');
    }
    for (const key of ['lips_teeth', 'brow_lash', 'eyes', 'face_features']) {
        if (typeof vir[key] !== 'string') continue;
        const c = cleanIdentityField(key, vir[key]);
        vir[key] = c.value;
        if (c.makeup) vir.makeup_nails = addLipMakeup(vir.makeup_nails, c.makeup);
        if (!String(vir[key]).trim()) delete vir[key];
    }
    // LOOK_NEEDED fill-in placeholders were stored as values ("<face or muzzle
    // shape, ears>") when a model copied the template unfilled.
    const placeholder = s => /<[^<>]{2,}>/.test(s) || /^\s*\.{3}\s*$/.test(s);
    for (const [key, val] of Object.entries(vir)) {
        if (typeof val === 'string' && placeholder(val)) delete vir[key];
        else if (Array.isArray(val)) vir[key] = val.filter(x => !(typeof x === 'string' && placeholder(x)));
        else if (val && typeof val === 'object') { for (const [k2, v2] of Object.entries(val)) if (placeholder(k2) || (typeof v2 === 'string' && placeholder(v2))) delete val[k2]; }
    }
    // Strip control fields
    delete vir.action;
    delete vir.name;
    return vir;
}

// ============================================================================
// STRIP LOGIC — fence-aware, RPG-HUD-friendly
// ============================================================================
function stripOrphanSyncBlocks(text) {
    const blocks = findOrphanSyncBlocks(text);
    if (!blocks.length) return text;
    let out = text;
    for (let i = blocks.length - 1; i >= 0; i--) {
        const b = blocks[i];
        out = out.slice(0, b.start) + out.slice(b.end);
    }
    return out;
}
// SURGICAL — find each `{...}` JSON object that looks like a VIR packet
// (has 3+ VIR keys) and remove ONLY that object. Walks braces with string/escape
// awareness. Never deletes content outside the matched braces — critical for
// preserving <pic prompt="..."> tags that may follow the JSON in the message.
function stripVirKeyFragments(text) {
    if (!text) return text;
    // Bare "gender" is deliberately absent: other trackers (rpg HUD) use it too,
    // and a packet needs 3+ hits to be classified, so the distinctive keys carry it.
    const KEY_RE = /"(?:schema|characters|new_characters|vir_delta|scene|scene_state|char_state|states|active|active_characters|outfit_layers|hair_state|body_fluids|voice_lock|voice_color|voice_gender|voice_vocab|voice_profanity|dialogue_color|face_features|skin_fur_scales|recall|recall_characters|aftermath|aftermath_marks|geometry|relationships|vad|scene_id|position|injuries|age_appearance|age_visible|ethnicity|height_visual|facial_hair|body_hair|makeup_nails|exposure|setting|size_class|proportions|stack)"\s*:/g;
    const masked = maskCodeFences(text); // protect RPG HUD's ```rpg, ```vir already-stripped, etc.
    const removals = []; // { start, end } byte ranges to delete
    // Scan for `{` that opens an object containing 3+ VIR keys; remove that object.
    let i = 0;
    while (i < masked.length) {
        if (masked[i] !== '{') { i++; continue; }
        let depth = 0, inStr = false, escape = false, end = -1;
        for (let j = i; j < masked.length; j++) {
            const ch = masked[j];
            if (escape) { escape = false; continue; }
            if (ch === '\\') { escape = true; continue; }
            if (ch === '"') { inStr = !inStr; continue; }
            if (inStr) continue;
            if (ch === '{') depth++;
            else if (ch === '}') { depth--; if (depth === 0) { end = j + 1; break; } }
        }
        if (end === -1) break; // unbalanced — bail, leave message alone
        const blob = masked.slice(i, end);
        // Count VIR keys inside this top-level object. 3+ = VIR packet.
        KEY_RE.lastIndex = 0;
        let keyHits = 0;
        while (KEY_RE.exec(blob) !== null) {
            keyHits++;
            if (keyHits >= 3) break;
        }
        if (keyHits >= 3) {
            removals.push({ start: i, end });
            i = end;
        } else {
            i++;
        }
    }
    if (!removals.length) return text;
    // Apply removals back-to-front so indices stay valid.
    let out = text;
    for (let r = removals.length - 1; r >= 0; r--) {
        out = out.slice(0, removals[r].start) + out.slice(removals[r].end);
    }
    return out.replace(/\n{3,}/g, '\n\n');
}
function stripVirFromMessage(text, processedRaw) {
    let updated = text || '';
    // 1. Exact removal: delete the exact raw blocks we successfully parsed
    for (const raw of processedRaw || []) {
        if (updated.includes(raw)) updated = updated.replace(raw, '');
    }
    // 2. Closed fence removal: delete fully closed ```vir fences
    updated = updated.replace(/```vir\b[\s\S]*?```/gi, '');
    
    // NOTE: Removed the greedy unclosed fence regex (/```vir\b[\s\S]*$/i) because it 
    // inadvertently deletes the <pic> tags placed by st-image-auto-generation.
    
    // 3. Fallback: Orphan block removal
    updated = stripOrphanSyncBlocks(updated);
    updated = stripVirKeyFragments(updated);
    return updated.replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * DOM-only strip: remove rendered ```vir code fences, orphan VIR JSON,
 * and bare VIR JSON from the DOM element without touching msg.mes.
 * Matches RPG HUD's stripHudFromDom() approach — safe for async image injection.
 */
const VIR_JSON_SIGNATURE = /"\s*schema\s*"\s*:\s*[123]\s*,\s*"\s*(?:characters|scene|states|new_characters|vir_delta|scene_state)/;
function stripVirFromDom(el) {
    if (!el) return;
    // 1. ST renders ```vir as <pre><code class="language-vir">. Remove those.
    el.querySelectorAll('pre:has(code.language-vir), code.language-vir').forEach(node => {
        const pre = node.closest('pre') || node;
        pre.remove();
    });
    // 2. Also catch VIR JSON in ANY <pre><code> block (AI may omit the vir language tag).
    //    Check text content for the VIR JSON signature.
    el.querySelectorAll('pre > code, pre').forEach(node => {
        const text = node.textContent || '';
        if (VIR_JSON_SIGNATURE.test(text)) {
            const pre = node.closest('pre') || node;
            pre.remove();
        }
    });
    // 3. Remove <vir_sync> XML tags if rendered
    if (/<vir_sync/i.test(el.innerHTML)) {
        el.innerHTML = el.innerHTML.replace(/<vir_sync\b[^>]*>[\s\S]*?<\/vir_sync>/gi, '');
    }
    // 4. Remove bare VIR JSON text that isn't inside a code block.
    //    Walk text nodes, find ones matching VIR JSON signature, remove them.
    if (VIR_JSON_SIGNATURE.test(el.textContent || '')) {
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, null);
        const toRemove = [];
        let node;
        while ((node = walker.nextNode())) {
            if (VIR_JSON_SIGNATURE.test(node.textContent || '')) {
                toRemove.push(node);
            }
        }
        for (const n of toRemove) n.parentNode?.removeChild(n);
    }
}

// ============================================================================
// WORLD LIFECYCLE
// ============================================================================
async function ensureWorldLoaded(worldName) {
    let data;
    let loadFailed = false;
    try {
        data = await loadWorldInfo(worldName);
    } catch (err) {
        loadFailed = true;
        warn(`loadWorldInfo failed for "${worldName}":`, err?.message || err);
    }
    if (!data || typeof data !== 'object') {
        // v6 P2-8: surface load failures. Earlier versions silently treated a
        // corrupt or missing lorebook as empty, which then got saved over the
        // existing on-disk file at the next sync, destroying user data.
        if (loadFailed && typeof toastr !== 'undefined') {
            toastr.error(
                `Could not load lorebook "${worldName}". A new empty one will be created. ` +
                'If you had data in this lorebook, restore from a backup before continuing.',
                'FF4 VIR — load failure',
                { timeOut: 8000 },
            );
        }
        data = { entries: {} };
    }
    getEntries(data);
    ensureSchemaEntry(data);        // v6 §3.2: maintain "FF4 VIR Rules" entry
    ensureRecoveryEntry(data);      // v6 §3.2: maintain "FF4 VIR Recovery" entry
    ensureFF4StateEntry(data);      // cleanup obsolete lorebook entry
    cleanupSceneStateEntry(data);   // migrate + cleanup obsolete lorebook entry
    const rerendered = normalizeProfileRows(data); // PIC rows follow the image profile
    if (rerendered) log(`profile ${getProfile()}: re-rendered ${rerendered} card(s) in "${worldName}"`);
    await saveWorldInfo(worldName, data, true);
    await updateWorldInfoList();
    return data;
}
async function activateCurrentWorld() {
    if (settings().bindToChat) {
        const boundChatLore = chat_metadata?.[WI_METADATA_KEY];
        if (boundChatLore && !isVirWorldName(boundChatLore) && (world_names || []).includes(boundChatLore) && !isUsingMergedChatLore()) {
            const resolution = await resolveChatLoreConflict(boundChatLore);
            if (resolution === 'cancel') {
                clearVirContract();
                updateStatus();
                return;
            }
        }
    }
    const worldName = currentWorldName();
    if (!worldName) return;
    const wiSettings = getWorldInfoSettings();
    const active = Array.isArray(selected_world_info) ? selected_world_info : [];
    const nonVirActive = active.filter(n => !isVirWorldName(n));
    const mergedChatLore = isUsingMergedChatLore();
    if (isVirDisabledForChat()) {
        if (active.length !== nonVirActive.length) {
            updateWorldInfoSettings(wiSettings, nonVirActive);
        }
        if (!mergedChatLore && typeof chat_metadata === 'object' && chat_metadata && chat_metadata[WI_METADATA_KEY] === worldName) {
            delete chat_metadata[WI_METADATA_KEY];
            try { await saveMetadata(); } catch (e) { warn('saveMetadata failed', e); }
            notifyLoreOperation(`Detached FF4 VIR lorebook "${worldName}" from this chat.`);
        }
        syncChatLorebookUi(mergedChatLore ? (chat_metadata?.[WI_METADATA_KEY] || '') : '');
        clearVirContract();
        updateStatus();
        return;
    }
    const data = await ensureWorldLoaded(worldName);
    rememberWorldChat(worldName);
    // Phase 1 — seed the user persona VIR so {{user}} is tracked too.
    try {
        seedUserPersonaVir(worldName, data);
        rebuildRosterEntry(data);
        rebuildPicBlockEntry(data);
        await saveWorldInfo(worldName, data, true);
    } catch (e) { warn('user persona seed failed', e); }
    // Chat-bound mode must use chat_metadata only. Putting the VIR world into
    // selected_world_info makes ST treat it as a global lorebook and breaks
    // per-chat attach/detach on chat switches.
    if (settings().bindToChat) {
        if (active.length !== nonVirActive.length) {
            updateWorldInfoSettings(wiSettings, nonVirActive);
        }
        const previousBound = chat_metadata?.[WI_METADATA_KEY];
        if (typeof chat_metadata === 'object' && chat_metadata && chat_metadata[WI_METADATA_KEY] !== worldName) {
            chat_metadata[WI_METADATA_KEY] = worldName;
            try { await saveMetadata(); } catch (e) { warn('saveMetadata failed', e); }
        }
        syncChatLorebookUi(worldName);
        if (previousBound !== worldName && isVirWorldName(worldName)) {
            notifyLoreOperation(`Attached FF4 VIR lorebook "${worldName}" to this chat.`);
        }
    } else {
        const nextGlobal = [...nonVirActive, worldName];
        updateWorldInfoSettings(wiSettings, [...new Set(nextGlobal)]);
        if (typeof chat_metadata === 'object' && chat_metadata && chat_metadata[WI_METADATA_KEY] === worldName) {
            delete chat_metadata[WI_METADATA_KEY];
            try { await saveMetadata(); } catch (e) { warn('saveMetadata failed', e); }
            notifyLoreOperation(`Detached FF4 VIR lorebook "${worldName}" from this chat.`);
        }
        syncChatLorebookUi('');
    }
    await injectVirContract();
    // v6 — injectVirState() removed. ST owns lorebook injection now.
    updateStatus();
}
async function deleteVirWorld(worldName) {
    if (!isVirWorldName(worldName)) return false;
    const wiSettings = getWorldInfoSettings();
    const active = Array.isArray(selected_world_info) ? selected_world_info : [];
    updateWorldInfoSettings(wiSettings, active.filter(n => n !== worldName));
    if (typeof chat_metadata === 'object' && chat_metadata && chat_metadata[WI_METADATA_KEY] === worldName) {
        delete chat_metadata[WI_METADATA_KEY];
        try { await saveMetadata(); } catch (e) { warn('saveMetadata failed', e); }
        notifyLoreOperation(`Detached FF4 VIR lorebook "${worldName}" from this chat.`);
    }
    syncChatLorebookUi('');
    const deleted = await deleteWorldInfo(worldName);
    if (deleted) { pruneWorldRecords(worldName); saveSettingsDebounced(); }
    return deleted;
}
async function cleanupVirForDeletedChat(chatId) {
    if (!settings().cleanupOnChatDelete || !chatId) return;
    const map = settings().worldChatMap || {};
    const matches = Object.entries(map).filter(([, info]) => mappedChatId(info) === String(chatId)).map(([w]) => w);
    if (!matches.length) return;
    let deleted = 0;
    for (const w of matches) if (await deleteVirWorld(w)) deleted++;
    if (deleted) toastr.info(`Deleted ${deleted} VIR lorebook(s) for removed chat.`, 'FF4 VIR Sync');
    await updateWorldInfoList(); updateStatus();
}

// ============================================================================
// VIR CONTRACT INJECTION (RPG-HUD-style — extension injects its own prompt)
// ============================================================================
// IN_CHAT depth strategy:
//   VIR_CONTRACT (static schema rules) → depth 4, mid-deep reference
//   VIR_STATE    (dynamic per-turn data) → depth 2, fresh per-turn
// Both as role=system so the AI treats them as operating instructions, not
// content. Preset's system block / world info / char description / chat history
// remain untouched — these slot into the chat stream as system messages at the
// chosen depths.
const VIR_CONTRACT_DEPTH = 4;
// PRIORITY reminder injected at depth 1 — sits between the user's last
// message and the assistant's response, making it the FRESHEST instruction
// the model sees. Content scales with miss count.
const VIR_PRIORITY_DEPTH = 1;
const POSITION_IN_CHAT = 2;

// ── Escalating priority reminder (depth-1 anti-miss) ─────────────────────────
// Three tiers. Default (no misses): a tiny pin so the rule stays fresh.
// After 1 miss: a short escalation. After 2+: a strong warning that quotes
// the miss back at the AI.
function buildPriorityReminder() {
    const st = settings();
    const misses = Math.max(0, st.consecutiveMisses || 0);
    // Plain ASCII and in step with the preset's VIR contract: the old text
    // carried mojibake dashes and demanded STATS/rpg ordering and "minimum
    // fields" that contradicted partial-delta updates.
    const ANTI_AGENT = '[REASONING MODE: single-pass RP. Apply rules silently - no rule-citation in reasoning, no draft-then-revise.]';
    if (misses === 0) {
        return `${ANTI_AGENT}
[VIR REMINDER] End the visible reply with one \`\`\`vir code fence holding a single-line schema 3 JSON packet. Partial deltas are fine; omitted fields persist.`;
    }
    return `${ANTI_AGENT}
[VIR PRIORITY - the previous ${misses === 1 ? 'reply' : `${misses} replies`} had no \`\`\`vir packet, so changed outfits, poses and props were not recorded.
This reply MUST end with one visible \`\`\`vir code fence (not inside reasoning or <details>): {"schema":3,"characters":[...changed fields only...],"scene":{"location":"...","time":"...","setting":"...","active":"..."},"states":[...],"recall":[...]}. Record every change since the last packet.
[END VIR PRIORITY]`;
}

// v6 P2-10: async so callers can await. setExtensionPrompt is sync in current
// ST builds but the signature may become async in future; awaiting both
// future-proofs the call sites and makes priority escalation deterministic
// before the next generation fires.
async function injectVirContract() {
    if (twoPassActive()) { clearVirContract(); return; }   // 6.13.0: the story request carries no packet contract
    if (isVirDisabledForChat() || !settings().contractInjection) return;
    try {
        const ctx = getContext();
        const setExtensionPrompt = ctx?.setExtensionPrompt || window.setExtensionPrompt;
        if (typeof setExtensionPrompt !== 'function') return;
        const mode = resolveTemplateMode(getEffectiveTemplate());
        const contract = `${VIR_CONTRACT}

${buildVirBudgetBlock()}

${buildTemplateModeBlock(mode)}`;
        // Main contract at depth 4 (full reference).
        await Promise.resolve(setExtensionPrompt('FF4_VIR_CONTRACT', contract, POSITION_IN_CHAT, VIR_CONTRACT_DEPTH, false, 'system'));
        // Priority reminder at depth 1 — fresh attention anchor. Escalates if AI keeps missing.
        const priority = buildPriorityReminder();
        await Promise.resolve(setExtensionPrompt('FF4_VIR_PRIORITY', priority, POSITION_IN_CHAT, VIR_PRIORITY_DEPTH, false, 'system'));
        // v6: lastInjectionPreview retired — diagnostics panel reads live state.
        log(`VIR contract injected IN_CHAT depth ${VIR_CONTRACT_DEPTH} | priority depth ${VIR_PRIORITY_DEPTH} (misses=${settings().consecutiveMisses||0})`);
    } catch (e) { warn('Contract injection failed', e); }
}
function clearVirContract() {
    try {
        const ctx = getContext();
        const setExtensionPrompt = ctx?.setExtensionPrompt || window.setExtensionPrompt;
        if (typeof setExtensionPrompt !== 'function') return;
        setExtensionPrompt('FF4_VIR_CONTRACT', '', POSITION_IN_CHAT, VIR_CONTRACT_DEPTH);
        setExtensionPrompt('FF4_VIR_PRIORITY', '', POSITION_IN_CHAT, VIR_PRIORITY_DEPTH);
    } catch { /* ignore */ }
}

/**
 * Build the dynamic VIR state context for injection at system-prompt level.
 * Mirrors RPG HUD's buildContext() — formatted, readable summary of the
 * CURRENT world state that the AI references when generating its reply.
 */
// v6 — DELETED: buildVirStateText() and injectVirState().
//
// Earlier versions dumped every VIR entry into a setExtensionPrompt block
// every turn, defeating SillyTavern's native keyword-gated lorebook engine
// (which would inject only entries whose name appears in chat). This made
// `smartTiers` decorative — the data was already in context whether the
// tier flags said to inject or not.
//
// v6 lets SillyTavern own all injection. The extension only writes
// well-formed lorebook entries with correct tier flags (constant / order /
// depth / key[]). ST then handles injection natively:
//   - constant=true  → always inject (PINNED / ACTIVE / RECALL)
//   - constant=false → keyword-gated by entry.key[] (OFFSCREEN — zero
//                      tokens until the character's name appears in chat)
//
// One-time debug preview is now built on demand from the live lorebook,
// see buildLastInjectionPreview() below.

// ============================================================================
// PIC BLOCK (6.9.0) — ready-to-copy picture sentences at depth 1, plus drift feedback
// ============================================================================
// The model pastes a stored row word for word only part of the time (GLM 5.2: identity 67%, wears 41% of pictures),
// and every rewording is a new face or outfit to the image model. The extension never rewrites the model's prompt; it
// hands the model the exact final sentences for everyone on scene, the scene/light words, and, when the last reply's
// pictures strayed from the rows, a short note built from the model's own sentence that says what to paste instead.
const VIR_EVENTS = { PARSED: 'ff4-vir:parsed' };
const PICBLOCK_ENTRY_COMMENT = 'FF4 VIR Pic Block';
const PICBLOCK_ORDER = 44;
const PICBLOCK_MAX_PEOPLE = 6;
const DRIFT_ROW_OK = 0.9;
const DRIFT_WEAR_OK = 0.8;
const DRIFT_WEAR_HOLD = 2;
const DRIFT_WEAR_HOLD_LINE = '[PIC_DRIFT] The last reply pasted every wears line in full. Do the same in this one: each wears line to its last word, the "opaque" and "covering" words included.';
const DRIFT_STREAK_CAP = 5;
const PIC_TAG_PROMPT_RE = /<(?:pic|image)\b[^>]*?\sprompt=(?:"([^"]*)"|'([^']*)')/gi;
const escapeRe = s => String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function picArticle(rest) { return /^[aeiou]/i.test(String(rest || '').trim()) ? 'an' : 'a'; }
function splitRow(row) {
    const text = String(row || '').trim();
    const at = text.indexOf(',');
    if (at < 0) return { head: text, rest: '' };
    return { head: text.slice(0, at).trim(), rest: text.slice(at + 1).trim() };
}
// 6.22.0: the name an original character's identity line starts with. A canon character keeps "Full name from Show"
// (the image model knows it); an original character's full name means nothing to an image model and a surname that
// is another person's first name ("Lissy Varkey" beside "Varkey") swapped the two in pictures.
function originalHead(name, vir) {
    return (settings().shortNameOriginals === false ? canonicalCharacterName(name, vir) : name) || name;
}
function picHead(name, vir) {
    const src = canonicalSourceName(vir);
    return (src && !isOriginalSource(src) ? buildPicIdentity(name, vir) : originalHead(name, vir)) || name;
}
const CATEGORY_ONLY_RE = /^(?:(?:casual|plain|simple|dark|light|normal|everyday|comfortable|nice)\s+)?(?:clothes|clothing|outfit|attire|garments)$/i;
function wearRowIsCategoryOnly(vir) {
    const pieces = [].concat(vir?.outfit || vir?.outfit_layers || []).map(x => compactPiece(x) || compactValue(x)).filter(Boolean);
    return pieces.length > 0 && pieces.every(p => CATEGORY_ONLY_RE.test(String(p).replace(/,.*$/, '').trim()));
}
// Booru tags for the Anima tag clause, from the species, the markers and the skin tone of a person. Written into the
// pic block as "{Name} tags: ..." (the model copies the line); never into a prompt.
const SPECIES_TAG_RULES = [
    [/\b(?:dark elf|drow|dunmer)\b/i, 'dark elf, pointy ears'],
    [/\b(?:high |wood |half-|half |night |blood )?elf\b|\belven\b|\belvish\b/i, 'elf, pointy ears'],
    [/\bdwarf\b/i, 'dwarf'],
    [/\borcs?\b|\bhalf-orc\b/i, 'orc, colored skin, tusks'],
    [/\bgoblins?\b/i, 'goblin, colored skin, pointy ears'],
    [/\b(?:succubus|incubus|demon|devil|tiefling|imp|oni)\b/i, '{demon}, demon horns, demon tail, demon wings'],
    [/\bvampires?\b/i, 'vampire, fangs'],
    [/\bdragon/i, '{dragon}, dragon horns, dragon tail, scales'],
    [/\b(?:kitsune|fox ?girl|fox ?boy|fox ?woman|fox ?man)\b/i, '{fox}, animal ears, fox ears, fox tail'],
    [/\b(?:cat ?girl|cat ?boy|cat ?woman|neko(?:mimi)?)\b/i, '{cat}, animal ears, cat ears, cat tail'],
    [/\b(?:wolf ?girl|wolf ?boy|werewolf|wolf ?woman)\b/i, '{wolf}, animal ears, wolf ears, wolf tail'],
    [/\b(?:bunny ?girl|rabbit ?girl)\b/i, 'rabbit girl, animal ears, rabbit ears, rabbit tail'],
    [/\b(?:anthro(?:pomorphic)?|furry|furred)\b/i, 'furry, {furry}, snout, body fur, claws'],
    [/\bslimes?\b/i, '{slime}, monster girl, colored skin'],
    [/\b(?:android|robot|cyborg|automaton|gynoid|golem)\b/i, 'android, mechanical parts, joints'],
    [/\bangels?\b/i, 'angel, angel wings, halo'],
    [/\b(?:mermaid|merfolk|merman)\b/i, 'mermaid, fish tail, scales'],
    [/\bharpy\b/i, 'harpy, feathered wings, talons'],
    [/\b(?:lamia|naga)\b/i, 'lamia, snake tail, scales'],
    [/\bgiant(?:ess)?\b|\bogre\b/i, 'giant, size difference'],
    [/\b(?:ghost|spirit|spectre|specter)\b/i, 'ghost'],
    [/\b(?:zombie|undead|lich|skeleton)\b/i, 'zombie'],
];
const MARKER_TAG_RULES = [
    [/\bhorns?\b/i, 'horns'], [/\btails?\b/i, 'tail'], [/\bwings?\b/i, 'wings'], [/\bfangs?\b/i, 'fangs'], [/\btusks?\b/i, 'tusks'],
    [/\bclaws?\b/i, 'claws'], [/\bpointed (?:elf )?ears|elf ears|pointy ears\b/i, 'pointy ears'], [/\bears on top|animal ears|furred ears\b/i, 'animal ears'],
    [/\bscales?\b|\bscaled\b/i, 'scales'], [/\bfur\b|\bfurred\b/i, 'body fur'], [/\bmuzzle|snout\b/i, 'snout'], [/\bhalo\b/i, 'halo'],
    [/\bhooves|hoof\b/i, 'hooves'], [/\bglowing eyes\b/i, 'glowing eyes'], [/\b(?:extra|four|six) arms\b/i, 'extra arms'], [/\bslit pupils\b/i, 'slit pupils'],
    [/\btentacles?\b/i, 'tentacles'], [/\bantennae?\b/i, 'antennae'],
];
function speciesTags(vir = {}) {
    const v = virExtract(vir);
    const p = genderPronoun(vir);
    const g = p === 'he' ? { demon: 'demon boy', dragon: 'dragon boy', fox: 'fox boy', cat: 'cat boy', wolf: 'wolf boy', furry: 'furry male', slime: 'slime boy' }
        : { demon: 'demon girl', dragon: 'dragon girl', fox: 'fox girl', cat: 'cat girl', wolf: 'wolf girl', furry: 'furry female', slime: 'slime girl' };
    const tags = [];
    const push = t => { for (const x of String(t || '').split(/\s*,\s*/)) { const y = x.replace(/\{(\w+)\}/g, (m, k) => g[k] || k).trim().toLowerCase(); if (y && !tags.includes(y)) tags.push(y); } };
    const species = String(compactValue(v.species) || '');
    for (const [re, t] of SPECIES_TAG_RULES) if (re.test(species)) { push(t); break; }
    const markers = String(compactValue(v.non_human) || '');
    for (const [re, t] of MARKER_TAG_RULES) if (re.test(markers)) push(t);
    const skin = String(compactValue(v.skin) || '').toLowerCase();
    if (/\b(?:deep brown|dark brown|very dark|ebony|dark|black)\b/.test(skin) && !/\bdark skin\b/.test(tags.join(', '))) push(`dark skin, dark-skinned ${p === 'he' ? 'male' : 'female'}`);
    else if (/\b(?:tan|tanned|golden brown|bronze|caramel)\b/.test(skin)) push('tan');
    const colour = skin.match(/\b(green|blue|purple|violet|red|grey|gray|stone-grey|pink|orange|yellow|gold|silver|white)\b/);
    if (colour && !/\bfur\b|\bscales?\b|\bhide\b/.test(skin) && !/\bcolored skin\b/.test(tags.join(', ')) && !/^(?:fair|porcelain|olive|tan|brown|deep)/.test(skin)) push(`colored skin, ${colour[1].replace('gray', 'grey').replace('stone-grey', 'grey')} skin`);
    // hair texture the sentence alone does not draw on Anima ("short black coily hair" came out as a straight bob)
    const hair = String(compactValue(v.hair) || '').toLowerCase();
    if (/\b(?:coily|kinky|curly|afro-textured|afro)\b/.test(hair)) push('curly hair');
    if (/\bdreadlocks?\b/.test(hair)) push('dreadlocks');
    if (/\bcornrows\b/.test(hair)) push('cornrows');
    return tags.slice(0, 9).join(', ');
}

// The two (Anima: three) lines the model copies for one person, in their final sentence form.
function buildPicBlockLines(name, vir, opts = {}) {
    const anima = (opts.profile || getProfile()) === 'anima';
    const lines = [];
    const head = picHead(name, vir);
    // 6.21.0: the Krea2 profile may use the short line too (switch, off): same person on MOSS in a 3-shot test, about 25 tokens a person a picture saved
    const row = (anima || settings().shortLookKrea) ? buildPicLookShortLine(name, vir) : buildPicLookLine(name, vir);
    // "human" is never written in a picture (the look lock drops it too); a real species word stays.
    const rest = splitRow(row).rest.replace(/^humans?(?:\s*,\s*|$)/i, '').trim();
    if (rest) lines.push(`${head} is ${picArticle(rest)} ${rest}.`);
    if (anima) {
        const tag = buildPicTagLine(name, vir);
        if (tag) lines.push(`${name} tag: ${tag}`);
        const st = speciesTags(vir);
        if (st) lines.push(`${name} tags: ${st}`);
    }
    const wear = buildPicWearLine(vir);
    // The bare words (areola size and colour, pubic hair) the model stored in anatomy; the builder gates them by the bare
    // regions, so they are empty while the person is dressed. Without them in the pasted line, areola types never
    // reached a picture (13 mentions in 558 Krea2 prompts).
    const bare = buildPicBareLine(vir);
    if (wearRowIsCategoryOnly(vir)) lines.push(`${name}'s outfit is not itemised: write each garment as the prose shows it, and send that list as outfit in this reply's vir.`);
    else if (!wear) lines.push(`${name}'s outfit is not stored: write each garment as the prose shows it, and send that list as outfit in this reply's vir.`);
    else if (/^completely nude\b/i.test(wear)) lines.push(`${name} is ${wear}${bare ? ', ' + bare : ''}.`);
    else lines.push(`${name} wears ${wear}${bare ? '; ' + bare : ''}.`);
    return lines;
}
function picBlockPeople(data) {
    const out = [];
    for (const [, entry] of characterEntries(data)) {
        const name = characterEntryName(entry);
        if (!name) continue;
        const onScene = entry.constant !== false && !entry.disable;
        const player = isPlayerName(name);
        if (!onScene && !player) continue;
        out.push({ name, entry, player });
    }
    // NPCs first (the foreground is the model's choice), the player last.
    out.sort((a, b) => Number(a.player) - Number(b.player));
    return out.slice(0, PICBLOCK_MAX_PEOPLE);
}
// 6.9.0: the light of the hour. LIGHT is saved once per room and the model copied it all evening (Meiri: "cool grey
// overcast light from a window" at 8:44 PM, saved at 4:52 PM); the block now says what time and weather it is, and
// flags a LIGHT that belongs to another part of the day. Nothing here touches the model's picture prompt.
const DAYLIGHT_RE = /\b(daylight|sunlight|sunlit|sunny|sun|sunshine|morning|noon|midday|afternoon|overcast|daylit|daytime)\b/i;
const NIGHT_LIGHT_RE = /\b(night|moon|moonlight|moonlit|dark|darkness|lamps?|lamplight|ceiling light|bulbs?|neon|street ?lights?|street ?lamps?|candles?|candlelight|fire|firelight|fireplace|lanterns?|tv|screen|glow|glowing|fluorescent|evening|dusk|sunset|twilight)\b/i;
const NIGHT_ONLY_RE = /\b(night|moon|moonlight|moonlit|darkness|starlight|midnight)\b/i;

function dayPart(time) {
    const t = String(time || '').trim().toLowerCase();
    if (!t) return '';
    const m = t.match(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?/);
    if (m) {
        let h = Number(m[1]) % 24;
        const ap = (m[3] || '').replace(/\./g, '');
        if (ap === 'pm' && h < 12) h += 12;
        if (ap === 'am' && h === 12) h = 0;
        if (h >= 5 && h < 7) return 'dawn';
        if (h >= 7 && h < 11) return 'morning';
        if (h >= 11 && h < 14) return 'midday';
        if (h >= 14 && h < 17) return 'afternoon';
        if (h >= 17 && h < 20) return 'evening';
        return 'night';
    }
    for (const [re, part] of [[/midnight|night/, 'night'], [/evening|dusk|sunset/, 'evening'], [/dawn|sunrise/, 'dawn'], [/morning/, 'morning'], [/noon|midday/, 'midday'], [/afternoon/, 'afternoon']]) {
        if (re.test(t)) return part;
    }
    return '';
}

// ── 6.16.0: story clock ──────────────────────────────────────────────────────
// The reply header ("**Thu, Dec 10, 2026 | 11:48 PM | Place - room | weather**") is the model's own calendar. Two chats
// of 2026-12-03 (two models) moved the date on a "*no reply for a week*" message and kept the minute, the room and the
// clothes for 15 story days: nothing here knew a date, and the block handed the old clock back as NOW.
const HEADER_RE = /\*\*([^*\n|]*)\|([^*\n|]*)\|([^*\n|]*)\|\s*([^*\n|]+?)\s*\*\*/;
const MONTH_RE = /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b/;
const MONTH_INDEX = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
/** The four parts of a reply's bold header, or null. */
function replyHeader(text) {
    const m = String(text || '').match(HEADER_RE);
    return m ? { date: m[1].trim(), time: m[2].trim(), place: m[3].trim(), weather: m[4].trim() } : null;
}
/** Day count of a story date ("Thu, Dec 10, 2026", "Tue, October 6, 2026", "6 Oct 2026", "2026-10-06"); null when unreadable. */
function storyDayNumber(text) {
    const t = String(text || '').toLowerCase();
    let y, mo, d;
    const iso = t.match(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/);
    if (iso) { y = Number(iso[1]); mo = Number(iso[2]) - 1; d = Number(iso[3]); }
    else {
        const mon = t.match(MONTH_RE), yr = t.match(/\b(\d{4})\b/);
        if (!mon || !yr) return null;
        const day = t.replace(yr[0], ' ').match(/\b(\d{1,2})(?:st|nd|rd|th)?\b/);
        if (!day) return null;
        y = Number(yr[1]); mo = MONTH_INDEX[mon[1].slice(0, 3)]; d = Number(day[1]);
    }
    if (!(y > 0) || !(mo >= 0 && mo <= 11) || !(d >= 1 && d <= 31)) return null;
    return Math.round(Date.UTC(y, mo, d) / 86400000);
}
/** Minutes since midnight of "11:48 PM", "23:48" or "9 AM"; null for words ("late evening") and bare numbers. */
function clockMinutes(time) {
    const m = String(time || '').trim().toLowerCase().match(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?/);
    if (!m || (!m[2] && !m[3])) return null;
    let h = Number(m[1]);
    const min = Number(m[2] || 0), ap = (m[3] || '').replace(/\./g, '');
    if (ap === 'pm' && h < 12) h += 12;
    if (ap === 'am' && h === 12) h = 0;
    return h > 23 || min > 59 ? null : h * 60 + min;
}
/** Minutes between two story moments; null when either date is unknown. An unreadable hour counts as the same hour. */
function storyElapsed(dateA, timeA, dateB, timeB) {
    const a = storyDayNumber(dateA), b = storyDayNumber(dateB);
    if (a == null || b == null) return null;
    return (b - a) * 1440 + ((clockMinutes(timeB) ?? 0) - (clockMinutes(timeA) ?? 0));
}
const STORY_JUMP_MINUTES = 300;     // five hours: 11:48 PM -> 12:05 AM is the same night, the morning after is a new day
const STORY_DAY_START = 300;        // 5:00 AM: the hours after midnight still belong to the evening before
/** The story day a moment belongs to (a day runs from 5 AM to 5 AM); null when the date is unknown. */
function storyNightNumber(date, time) {
    const day = storyDayNumber(date);
    if (day == null) return null;
    const c = clockMinutes(time);
    return day - (c != null && c < STORY_DAY_START ? 1 : 0);
}
/** A packet takes the header's date, and its hour when the packet sent none, before it is stored. */
function fillSceneClockFromHeader(sync, text) {
    const head = replyHeader(text);
    if (!sync || typeof sync !== 'object' || !head) return;
    const scene = sync.scene && typeof sync.scene === 'object' ? sync.scene : null;
    if (storyDayNumber(scene?.date) == null && storyDayNumber(head.date) != null) (sync.scene = scene || {}).date = head.date;
    if (sync.scene && !compactValue(sync.scene.time) && clockMinutes(head.time) != null) sync.scene.time = head.time;
}
/** The clocks of the newest bot replies, newest first, up to `endIndex` (default: the end of the chat). */
function latestClocks(max = 3, endIndex = null) {
    const chat = getContext()?.chat;
    const out = [];
    if (!Array.isArray(chat)) return out;
    for (let i = endIndex == null ? chat.length - 1 : Math.min(endIndex, chat.length - 1); i >= 0 && out.length < max; i--) {
        const msg = chat[i];
        if (!msg || msg.is_user || msg.is_system) continue;
        const head = replyHeader(msg.mes);
        out.push({ index: i, date: head?.date || '', time: head?.time || '', day: head ? storyNightNumber(head.date, head.time) : null });
    }
    return out;
}
/** The newest step between two consecutive replies where a new story day began and five hours or more passed. */
function lastDayJump(clocks) {
    for (let k = 0; k + 1 < clocks.length; k++) {
        const to = clocks[k], from = clocks[k + 1];
        if (to.day == null || from.day == null || to.day <= from.day) continue;
        if (storyElapsed(from.date, from.time, to.date, to.time) < STORY_JUMP_MINUTES) continue;
        return { from, to, age: k, days: to.day - from.day };
    }
    return null;
}
/**
 * NPCs in the block whose clothes were stored before the last day jump. Null when there is no jump in the last three
 * replies, when the stored date has not reached it yet (the jump reply is being regenerated) or when nobody is behind.
 * `replyWritten` (request 2 of two-request mode): the reply exists but its packet does not, so its header is the date.
 * The player is left out: the player's clothes are the player's to say.
 */
function openDayQuestion(data, endIndex = null, opts = {}) {
    if (settings().storyClock === false) return null;
    const jump = lastDayJump(latestClocks(3, endIndex));
    if (!jump) return null;
    const scene = parseSceneEntry(findSceneEntry(data)?.content || '');
    const stored = storyNightNumber(scene.date, scene.time);
    if (!opts.replyWritten && (stored == null || stored < jump.to.day)) return null;
    const names = picBlockPeople(data).filter(p => {
        if (p.player) return false;
        const v = entryVir(p.entry);
        const day = storyNightNumber(v.outfit_date, v.outfit_time);
        return day != null && day < jump.to.day && Boolean(buildPicWearLine(v));
    }).map(p => p.name);
    return names.length ? { jump, names, date: opts.replyWritten ? jump.to.date : scene.date, time: opts.replyWritten ? jump.to.time : scene.time } : null;
}
/** Each person's clothes carry the story moment they were last sent on (hidden fields, kept by the per-reply backup). */
function stampOutfitDates(data, sentNames, now, base) {
    const sent = new Set([...(sentNames || [])].map(n => String(n).toLowerCase()));
    for (const [, entry] of characterEntries(data)) {
        const name = characterEntryName(entry);
        if (!name) continue;
        const vir = entryVir(entry);
        const isSent = sent.has(name.toLowerCase());
        // Clothes with no stamp (a chat from before 6.16.0, a person the packet did not dress) count from the last
        // stored moment, so the first day jump after them is noticed.
        const want = isSent ? now : (!vir.outfit_date && asPieceArray(vir.outfit).length ? base : null);
        if (!want?.date || (vir.outfit_date === want.date && (vir.outfit_time || '') === (want.time || ''))) continue;
        vir.outfit_date = want.date;
        vir.outfit_time = want.time || '';
        stampEntryVir(entry, vir);
    }
}
function buildDayDriftLines(data, opts = {}) {
    const open = openDayQuestion(data, null, opts);
    if (!open) return [];
    const n = open.jump.days;
    const poss = open.names.map(x => `${x}'s`).join(' and ');
    return [`[DAY_DRIFT] It is ${open.date}, ${n} day${n === 1 ? '' : 's'} after the last scene, and ${poss} clothes above are from before that. If they changed since, write today's clothes in every picture instead of that line and send them as outfit (with exposure) in this reply's vir; if not, send the same outfit so it counts for today.`];
}

// The only line that reaches the reply which answers a time-jump message: everything above is built after a reply.
const TIME_COUNT = '(?:\\d+|an?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|a few|few|a couple of|couple of|couple|several|some|many|half an?)';
const TIME_FILL = '(?:(?:more|whole|full|long|entire)\\s+)*';
// Said anywhere outside quotation marks.
const TIME_JUMP_STRONG = [
    // "2 days passed", "a week later", "3 MORE DAYS passed", "2 days too passed" (Priya chat), "two weeks have gone by"
    new RegExp(`\\b(?:${TIME_COUNT}\\s+)?${TIME_FILL}(?:hours?|days?|nights?|weeks?|fortnights?|months?|years?)(?:\\s+(?:too|also|again|more|just|now|then|soon|slowly|quietly|have|has|had)){0,3}\\s+(?:pass(?:ed|es)?|later|went by|go(?:es)? by|gone by)\\b`, 'i'),
    /\b(?:the\s+)?(?:next|following)\s+(?:morning|day|afternoon|evening|night)\b/i,
    /\btime\s*-?\s*skips?\b|\bskips?\s+(?:ahead|forward)\b|\bfast[\s-]*forwards?\b/i,
];
// Only in narration (between asterisks). In speech these look back: replaying the Simran chat of 2026-12-03, "for 1
// month u did it instead" and "messaged me for one month without getting any reply" were talk about the gap, not a jump.
const TIME_JUMP_NARRATION = [
    new RegExp(`\\bafter\\s+${TIME_COUNT}\\s+${TIME_FILL}(?:hours?|days?|nights?|weeks?|fortnights?|months?|years?)\\b`, 'i'),
    new RegExp(`\\bfor\\s+(?:${TIME_COUNT}|the (?:whole|past|last))\\s+${TIME_FILL}(?:days?|nights?|weeks?|fortnights?|months?|years?)\\b`, 'i'),
    /\b(?:the\s+)?(?:next|following)\s+(?:week|weekend|month|year)\b/i,
    /\blater\s+that\s+(?:day|night|evening|afternoon|week)\b/i,
];
// "*reply to her: ...*", "*msg to her : ...*": what follows the colon is speech, although it stands between asterisks.
const SPEECH_LEAD_RE = /\b(?:repl(?:y|ies|ied)|msg|messages?|messaged|texts?|texted|says?|said|tells?|told|types?|typed|writes?|wrote|sends?|sent|asks?|asked|answers?|answered)\b[^:*\n]{0,30}:/i;
/** Where a player message says time passed: { phrase, narration } or null. Speech in quotation marks does not count. */
function findTimeJump(text) {
    const t = String(text || '').replace(/"[^"\n]*"|“[^”\n]*”/g, ' ');
    const find = (s, res) => { for (const re of res) { const m = s.match(re); if (m) return m[0].replace(/\s+/g, ' ').trim().slice(0, 60); } return ''; };
    const narration = [...t.matchAll(/\*([^*]+)\*/g)].map(m => { const cut = m[1].search(SPEECH_LEAD_RE); return cut >= 0 ? m[1].slice(0, cut) : m[1]; });
    for (const part of narration) {
        const hit = find(part, [...TIME_JUMP_STRONG, ...TIME_JUMP_NARRATION]);
        if (hit) return { phrase: hit, narration: true };
    }
    const hit = find(narration.length ? t.replace(/\*[^*]+\*/g, ' ') : t, TIME_JUMP_STRONG);
    return hit ? { phrase: hit, narration: false } : null;
}
/** The words of a player message that say time passed, or ''. */
function timeJumpPhrase(text) {
    return findTimeJump(text)?.phrase || '';
}
/** The [TIME_JUMP] line for the reply being written, or ''. `type` is the generation type; continue and quiet runs get none. */
function buildTimeJumpLine(type, twoPass = false) {
    const s = settings();
    if (s.enabled !== true || s.storyClock === false || isVirDisabledForChat()) return '';
    if (!type || ['continue', 'quiet', 'impersonate'].includes(String(type))) return '';
    const chat = getContext()?.chat;
    if (!Array.isArray(chat)) return '';
    let user = null, userIndex = -1, after = 0;
    for (let i = chat.length - 1; i >= 0; i--) {
        const m = chat[i];
        if (!m || m.is_system) continue;
        if (m.is_user) { user = m; userIndex = i; break; }
        after++;
    }
    // The newest message must be the player's; a swipe still has the reply it replaces behind it.
    if (!user || after > (String(type) === 'swipe' ? 1 : 0)) return '';
    const found = findTimeJump(user.mes);
    if (!found) return '';
    // Words outside asterisks right after a reply that jumped a day are talk about that gap ("a month passed and you never called").
    if (!found.narration && lastDayJump(latestClocks(3, userIndex))?.age === 0) return '';
    const phrase = found.phrase;
    const player = getContext()?.name1 || 'the player';
    const state = twoPass ? "everyone present in that day's clothes"
        : "everyone present in that day's clothes, sent as outfit, exposure and hair_state, with scene.date, time, location, setting, props and light";
    const secret = twoPass ? 'goes only in Thoughts' : 'goes in Thoughts and a recall SECRET row';
    return `[TIME_JUMP] The newest message moves time on ("${phrase}"). If the story moves to that later moment, open a new scene at its own hour and place; a night or more: ${state}. Gap events: what ${player} would know opens the scene; what ${player} would not know ${secret}.`;
}
/** Adds the line to the prompt-time copy of the picture block (or of the scene). Lorebook files are not changed. */
function applyTimeJump(lists, type, twoPass = false) {
    const line = buildTimeJumpLine(type, twoPass);
    if (!line) return 0;
    const all = (Array.isArray(lists) ? lists : []).filter(Array.isArray);
    for (const comment of twoPass ? [SCENE_ENTRY_COMMENT] : [PICBLOCK_ENTRY_COMMENT, SCENE_ENTRY_COMMENT]) {
        for (const list of all) {
            const i = list.findIndex(e => e?.comment === comment && !e.disable && String(e.content || '').trim());
            if (i >= 0) { list[i] = { ...list[i], content: `${list[i].content}\n${line}` }; return 1; }
        }
    }
    return 0;
}

/** Weather word of the latest reply header ("**Tue, October 6, 2026 | 4:35 PM | Place - room | overcast**"). */
function latestHeaderWeather() {
    const chat = getContext()?.chat;
    if (!Array.isArray(chat)) return '';
    for (let i = chat.length - 1, seen = 0; i >= 0 && seen < 6; i--) {
        const msg = chat[i];
        if (!msg || msg.is_user || msg.is_system) continue;
        seen++;
        const m = String(msg.mes || '').match(/\*\*[^*\n|]*\|[^*\n|]*\|[^*\n|]*\|\s*([^*\n|]+?)\s*\*\*/);
        if (m) return m[1].trim().toLowerCase().slice(0, 40);
    }
    return '';
}

function buildPicBlockNowLines(scene) {
    const part = dayPart(scene?.time);
    const weather = latestHeaderWeather();
    if (!scene?.time && !weather) return [];
    const lines = [`NOW: ${[scene?.date, scene?.time, part && part !== String(scene?.time || '').toLowerCase() ? part : '', weather].filter(Boolean).join(', ')}.`];
    const light = String(scene?.light || '').replace(/\.+$/, '');
    let should = '';
    if (light && part === 'night' && DAYLIGHT_RE.test(light) && !NIGHT_LIGHT_RE.test(light)) {
        should = 'night: the room\'s lamp, ceiling light or screen glow and a black window (outdoors: street lamps or moonlight under a dark sky)';
    } else if (light && ['morning', 'midday', 'afternoon'].includes(part) && NIGHT_ONLY_RE.test(light) && !DAYLIGHT_RE.test(light)) {
        should = `${part}: daylight from the window or the sky`;
    }
    if (should) lines.push(`[LIGHT_DRIFT] LIGHT ("${light}") was saved at another hour; it is ${should}. Write that light in every picture and send scene.light in this reply's vir.`);
    return lines;
}

// Relative heights between people in the block, as stored ("Aomi is a head shorter than Etwin."), one per pair; numeric
// and "average" heights and comparisons with someone not in the block are left out.
function buildPicBlockSizeLine(people) {
    const names = people.map(p => p.name);
    const pairs = new Set();
    const out = [];
    for (const p of people) {
        const hv = buildPicScaleLine(entryVir(p.entry)).trim().replace(/\.+$/, '');
        if (!hv || /^(?:about |roughly |of )?(?:an? )?average\b/i.test(hv)) continue;
        const other = names.find(n => n !== p.name && new RegExp(`\\b${escapeRe(n)}\\b`, 'i').test(hv));
        if (!other) continue;
        const key = [p.name, other].sort().join('|');
        if (pairs.has(key)) continue;
        pairs.add(key);
        out.push(`${p.name} is ${hv}.`);
    }
    if (!out.length) return '';
    return `SIZE: ${out.join(' ')} Every picture with both keeps the size words in the shot sentence. ONLY in a picture where both stand upright: one body-part anchor in the placement sentence (a head shorter = the top of the shorter one's head level with the taller one's chin; smaller still = chest or hip). Anyone kneeling, sitting, lying, bent over, hanging or carried: no anchor and no "level with" words.`;
}
function buildPicBlockContent(data, opts = {}) {
    const people = picBlockPeople(data);
    if (!people.length) return '';
    const lines = ['[PIC_BLOCK]'];
    for (const p of people) {
        const vir = entryVir(p.entry);
        for (const l of buildPicBlockLines(p.name, vir)) lines.push(l);
        // 6.9.0: the old note ("these lines are for third-person shots") read as optional; GLM left the player's block out
        // of shots that named him and Krea2 drew a second copy of the other woman (Stella replay, 2026-11-06).
        if (p.player) lines.push(`(${p.name} is the player. Every picture that names or shows ${p.name} carries both lines above, like everyone else; only a first-person view from ${p.name}'s eyes leaves them out.)`);
    }
    // 6.9.0: the stored relative height ("a head shorter than Etwin") never reached a picture: Krea2 drew a 1.82 m woman
    // and a "shorty" the same size. One SIZE line per pair of people in the block, for the placement sentence.
    const sizeLine = buildPicBlockSizeLine(people);
    if (sizeLine) lines.push(sizeLine);
    const sceneEntry = findSceneEntry(data);
    if (sceneEntry) {
        const scene = parseSceneEntry(sceneEntry.content || '');
        const bits = [];
        if (scene.setting) bits.push(`SCENE: ${scene.setting.replace(/\.+$/, '')}.`);
        if (scene.props) bits.push(`PROPS: ${scene.props.replace(/\.+$/, '')}.`);
        if (scene.light) bits.push(`LIGHT: ${scene.light.replace(/\.+$/, '')}.`);
        if (bits.length) lines.push(bits.join(' '));
        for (const l of buildPicBlockNowLines(scene)) lines.push(l);
    }
    // 6.11.0: Anima keeps at most three people apart; four full blocks made prompts of 2,500-2,800 characters (its limit
    // is 1,800) and the women swapped hair and clothes. Krea2 holds five and keeps its "everyone in the room" rule.
    if (getProfile() === 'anima' && people.length >= 4) lines.push(`MANY: ${people.length} people are stored and this picture model keeps two apart. Each <pic> shows the one or two people its beat is about, with their lines; the others are not named in that picture.`);
    // 6.16.0: "word for word" had no exception, so a model that dressed someone for a new day was told to put the old
    // clothes back; and NOW is the clock of the LAST reply, which the model copied into the header after a time jump.
    lines.push("USE: every picture that shows a person carries that person's lines above word for word (the identity sentence, then the wears sentence; a person whose clothes change in this reply gets the new wears sentence instead, sent as outfit in the vir), then that person's pose, hands and eyes; the room sentence starts from SCENE and PROPS; the light sentence fits NOW (time of day and weather), from LIGHT when LIGHT fits. NOW is the last reply's clock: when the newest message moves time on, the header, the room and the light follow the new moment.");
    const dayLines = buildDayDriftLines(data, opts);
    for (const l of dayLines) lines.push(l);
    const drift = settings().picDrift;
    if (drift && drift.world === currentWorldName() && Array.isArray(drift.lines)) for (const l of drift.lines.slice(0, 3 - dayLines.length)) lines.push(l);
    lines.push('[/PIC_BLOCK]');
    return lines.join('\n');
}
function findPicBlockEntry(data) {
    return Object.values(getEntries(data)).find(e => e?.comment === PICBLOCK_ENTRY_COMMENT);
}
// Rebuilds the entry from the stored cards and scene. Returns true when the entry changed.
function rebuildPicBlockEntry(data) {
    if (!data) return false;
    // 6.9.1: people and room agree before the block is written (a bag lying in PROPS is not on a shoulder).
    const reconciled = reconcileCarriedProps(data);
    const entries = getEntries(data);
    let entry = findPicBlockEntry(data);
    const enabled = settings().picBlockInjection !== false && !isVirDisabledForChat();
    const content = enabled ? buildPicBlockContent(data) : '';
    if (!entry) {
        if (!content) return reconciled;
        const uid = nextUid(data);
        entry = enforceVirRecursionFlags(makeEntry({ uid, key: ['VIR_PICBLOCK'], comment: PICBLOCK_ENTRY_COMMENT, content, constant: true, order: PICBLOCK_ORDER, depth: 1, position: 4, excludeRecursion: true, preventRecursion: true }));
        entries[uid] = entry;
        return true;
    }
    const shape = e => JSON.stringify([e.content, e.constant, e.disable, e.depth, e.position, e.order]);
    const before = shape(entry);
    entry.content = content;
    entry.constant = Boolean(content);
    entry.disable = !content;
    entry.order = PICBLOCK_ORDER; entry.depth = 1; entry.position = 4;
    enforceVirRecursionFlags(entry);
    return shape(entry) !== before || reconciled;
}

// ── Drift feedback ────────────────────────────────────────────────────────────
function picPromptsOf(msg) {
    const out = [];
    for (const m of String(msg?.mes || '').matchAll(PIC_TAG_PROMPT_RE)) out.push(String(m[1] ?? m[2] ?? ''));
    if (!out.length) {
        const stored = msg?.extra?.inlineImagePrompts;
        if (stored && typeof stored === 'object') {
            for (const k of Object.keys(stored).sort((a, b) => Number(a.replace(/\D+/g, '')) - Number(b.replace(/\D+/g, '')))) out.push(String(stored[k] || ''));
        }
    }
    return out.filter(Boolean);
}
const rowFragments = row => String(row || '').split(',').slice(1).map(x => x.trim().toLowerCase()).filter(x => x && !/^humans?$/.test(x));
const wearFragments = row => String(row || '').split(/[;,]/).map(x => x.trim().toLowerCase()).filter(Boolean);
const fragCoverage = (lo, frags) => frags.length ? frags.filter(f => lo.includes(f)).length / frags.length : 1;
// A person named only as "Etwin's right hand" is the camera (first-person shot), not a drawn body.
// The names a prompt may use for a stored person: the short name and the full name head ("Rio Inagawa" for "Rio").
function personNameForms(name, vir) {
    const forms = new Set([String(name || '').trim()]);
    const full = String(canonicalCharacterName(name, vir || {}) || '').trim();
    if (full) forms.add(full);
    return [...forms].filter(Boolean);
}
const nameAlt = (name, vir) => personNameForms(name, vir).map(escapeRe).join('|');
function namedAsBodyOnly(prompt, name, vir) {
    const esc = '(?:' + nameAlt(name, vir) + ')';
    const all = (prompt.match(new RegExp('\\b' + esc + '\\b', 'gi')) || []).length;
    if (!all) return true;
    const limbs = (prompt.match(new RegExp('\\b' + esc + "'s (?:(?:right|left|both|own) )?(?:hands?|forearms?|arms?|fingers?|fingertips?|palms?|wrists?|knees?|legs?|lap|thighs?|feet|foot|chest|shoulders?)\\b", 'gi')) || []).length;
    // 6.16.0: "a first-person view from Etwin's eyes" names the camera, not a person in the picture (the block teaches
    // that very phrase). It was counted as naming Etwin and gave a false identity drift line (Simran chat, 2026-12-03).
    const cam = (prompt.match(new RegExp('\\b(?:from|through)\\s+' + esc + "'s (?:own )?(?:eyes|eye level|eye height|point of view|pov|viewpoint|perspective)\\b", 'gi')) || []).length;
    return limbs + cam >= all;
}
// Compares a reply's picture prompts with the stored rows: share of each row's words found in the prompt (the same
// measure as tools/kimi-presets/audit_kimi.py), the worst picture per person, missing or pronoun-subject wears lines.
function measurePicDrift(msg, data, opts = {}) {
    const prompts = picPromptsOf(msg);
    if (!prompts.length) return null;
    const profile = opts.profile || getProfile();
    const people = characterEntries(data).map(([, e]) => ({ name: characterEntryName(e), vir: entryVir(e) })).filter(p => p.name);
    const per = {};
    const lines = [];
    let pronounWears = 0;
    // 6.16.0: a person whose clothes changed in this reply (outfit in the packet, or taken over from the pictures), or
    // who has an open day question, is not measured against a wears line: it was "shortened wears line ... paste it
    // word for word" right after a correct change of clothes, plus two hold replies, and pushed the old clothes back.
    const fresh = new Set([...(opts.fresh || [])].map(n => String(n).toLowerCase()));
    prompts.forEach((prompt, k) => {
        const lo = prompt.toLowerCase();
        pronounWears += (lo.match(/\b(?:she|he|they) wears?\b/g) || []).length;
        for (const p of people) {
            if (namedAsBodyOnly(prompt, p.name, p.vir)) continue;
            const look = buildPicLookLine(p.name, p.vir);
            const short = (profile === 'anima' || settings().shortLookKrea) ? buildPicLookShortLine(p.name, p.vir) : '';
            const cov = Math.max(fragCoverage(lo, rowFragments(look)), short ? fragCoverage(lo, rowFragments(short)) : 0);
            const wear = fresh.has(p.name.toLowerCase()) ? '' : buildPicWearLine(p.vir);
            const wearCov = wear ? fragCoverage(lo, wearFragments(wear)) : 1;
            const hasWears = new RegExp('\\b(?:' + nameAlt(p.name, p.vir) + ")(?:'s)?\\s+(?:wears|is wearing|is dressed|is (?:completely |fully )?(?:nude|naked))\\b", 'i').test(prompt);
            const rec = per[p.name] || (per[p.name] = { pics: 0, cov: 1, wearCov: 1, wearsMissing: 0 });
            rec.pics++;
            rec.cov = Math.min(rec.cov, cov);
            rec.wearCov = Math.min(rec.wearCov, wearCov);
            if (wear && !hasWears) rec.wearsMissing++;
            if (lines.length >= 3) continue;
            if (cov < DRIFT_ROW_OK) {
                const own = (prompt.match(new RegExp('\\b(?:' + nameAlt(p.name, p.vir) + ')\\b[^.]*?\\bis\\b[^.]*\\.', 'i')) || [''])[0].trim().slice(0, 140);
                // 6.11.0: named by place only ("Hana stands camera-right behind them"): Krea2 draws such a person as a copy.
                if (!own && !hasWears && cov < 0.15) lines.push(`[PIC_DRIFT] Last reply, picture ${k + 1} named ${p.name} without ${p.name}'s two lines. Every person named in a picture gets both lines above, word for word.`);
                else lines.push(`[PIC_DRIFT] Last reply, picture ${k + 1}: ${own ? `"${own}"` : `${p.name}'s identity sentence`} is not ${p.name}'s stored row (${Math.round(cov * 100)}% of its words). Paste ${p.name}'s lines above word for word.`);
            } else if (wear && !hasWears) {
                lines.push(`[PIC_DRIFT] Last reply, picture ${k + 1} had no "${p.name} wears" sentence. Paste ${p.name}'s wears line above.`);
            } else if (wear && wearCov < DRIFT_WEAR_OK) {
                // 6.11.0: the second picture of a reply shortened the line ("opaque", "covering …" gone): name what is missing.
                const missing = wearFragments(wear).filter(f => !lo.includes(f)).slice(0, 3).map(f => `"${f}"`).join(', ');
                lines.push(`[PIC_DRIFT] Last reply, picture ${k + 1} shortened ${p.name}'s wears line (missing ${missing}). Every picture carries ${p.name}'s wears line above in full, word for word.`);
            }
        }
    });
    if (pronounWears && lines.length < 3) lines.push('[PIC_DRIFT] "She wears" / "He wears" names nobody: every wears sentence starts with the person\'s name.');
    const summary = { pics: prompts.length, pronounWears, people: {} };
    for (const [name, rec] of Object.entries(per)) summary.people[name] = { pics: rec.pics, cov: Math.round(rec.cov * 100) / 100, wearCov: Math.round(rec.wearCov * 100) / 100, wearsMissing: rec.wearsMissing };
    return { summary, lines };
}
function describePicDrift(worldName) {
    const d = settings().picDrift;
    if (!d || !worldName || d.world !== worldName || !d.summary) return 'none measured';
    const bits = Object.entries(d.summary.people || {}).map(([name, r]) => `${name} ${Math.round(r.cov * 100)}%${r.wearsMissing ? ', no wears line' : r.wearCov < DRIFT_WEAR_OK ? `, wears ${Math.round(r.wearCov * 100)}%` : ''}`);
    if (d.summary.pronounWears) bits.push(`"she/he wears" x${d.summary.pronounWears}`);
    const text = bits.length ? bits.join('; ') : 'no stored person named';
    return d.lines?.length ? `${text} (feedback on, streak ${d.streak})` : `${text} (clean)`;
}
// 6.11.0 — a new person's create packet sometimes arrives without clothes while the same reply's picture says
// "{Name} wears …" (V6 live test: a pink bikini in picture 1, nothing stored, an invented black one in the next reply,
// then a portrait "bare from the waist down"). The picture's own sentence, minus the coverage words this extension adds
// to a wears line, is stored as that person's outfit. A later packet that sends outfit replaces it like any update.
const WEAR_COVER_SUFFIX_RE = /,\s*(?:closed,\s*)?(?:opaque,\s*)?(?:buttoned closed over|covering) (?:her|his|their) (?:chest, hips and butt|hips, butt and legs|hips and butt|chest)|,\s*completely dry|,\s*a white camisole underneath|,\s*opaque\b/gi;
function outfitFromPicSentence(prompt, name, vir) {
    const m = String(prompt || '').match(new RegExp('\\b(?:' + nameAlt(name, vir) + ')\\s+(?:wears|is wearing)\\s+([^.]*)\\.', 'i'));
    if (!m) return '';
    const text = m[1].replace(WEAR_COVER_SUFFIX_RE, '').trim();
    if (!text || /^(?:nothing|no clothes)\b/i.test(text)) return '';
    const pieces = (text.includes(';') ? text.split(';') : text.split(',')).map(x => x.trim().replace(/^and\s+/i, '')).filter(Boolean);
    return pieces.join('; ');
}
const DAY_GARMENT_RE = /\b(blouse|shirt|t-shirt|tee|top|sweater|jumper|hoodie|cardigan|jacket|blazer|tunic|camisole|tank|robe|kimono|coat|vest|uniform|dress|gown|jumpsuit|overalls|bodysuit|skirt|trousers|pants|jeans|shorts|leggings|slacks|hakama|bikini|swimsuit|sare?e|sari|salwar|kameez|kurta|kurti|lehenga|choli|churidar|anarkali|sherwani|dhoti|lungi|nightie|nightgown|nightdress|pyjamas?|pajamas?|suit|scrubs|apron)\b/i;
/**
 * The clothes the reply's pictures agree on for one person, as an outfit list, or '' when they are not a change of
 * clothes: a picture draws the person without a wears sentence, two pictures disagree, nothing new is worn (the stored
 * line pasted or shortened, a garment taken off) or the new piece is not a garment that covers the body.
 */
function dayOutfitFromPics(prompts, name, vir, data) {
    const drawn = prompts.filter(p => !namedAsBodyOnly(p, name, vir));
    if (!drawn.length) return '';
    const scene = parseSceneEntry(findSceneEntry(data)?.content || '');
    const off = [...asPieceArray(vir.removed), ...splitProps(scene.props || '')];
    const lists = drawn.map(p => outfitFromPicSentence(p, name, vir).split(/\s*;\s*/).filter(x => x && !off.some(o => samePieceObject(o, x))));
    if (lists.some(l => !l.length)) return '';
    const first = lists[0];
    const within = (a, b) => a.filter(x => b.some(y => samePieceObject(x, y))).length / a.length;
    if (!lists.every(l => within(first, l) >= DRIFT_WEAR_OK && within(l, first) >= DRIFT_WEAR_OK)) return '';
    const stored = [...asPieceArray(vir.outfit), ...asPieceArray(vir.underwear)];
    const fresh = first.filter(x => !stored.some(o => samePieceObject(o, x)));
    if (!fresh.some(x => DAY_GARMENT_RE.test(x))) return '';
    return first.join('; ');
}
async function fillOutfitFromPics(msg, opts = {}) {
    const prompts = picPromptsOf(msg);
    if (!prompts.length) return [];
    // 6.12.0: only a person this reply created without clothes is filled. Before, anyone whose wears line was empty
    // was dressed from the picture sentence: Vikram, created naked ("outfit":"nothing"), got the jeans of a picture
    // written while he was still dressed (Neha chat, 2026-11-21).
    const only = opts.created ? new Set([...opts.created].map(n => String(n).toLowerCase())) : null;
    const worldName = currentWorldName();
    if (!worldName) return [];
    const data = await loadWorldInfo(worldName);
    if (!data) return [];
    // 6.16.0: after a day jump a model often dresses someone for the new day in the pictures and leaves outfit out of
    // the packet. While that day question is open, clothes that every picture of the person agrees on are taken over.
    const open = openDayQuestion(data, opts.messageId ?? null);
    const sent = new Set([...(opts.fresh || [])].map(n => String(n).toLowerCase()));
    const asked = new Set((open ? open.names : []).map(n => n.toLowerCase()).filter(n => !sent.has(n)));
    if (only && !only.size && !asked.size) return [];
    const filled = [];
    for (const [, entry] of characterEntries(data)) {
        const name = characterEntryName(entry);
        const vir = entryVir(entry);
        if (!name) continue;
        if (asked.has(name.toLowerCase())) {
            const outfit = isPlayerName(name) ? '' : dayOutfitFromPics(prompts, name, vir, data);
            if (outfit && applyDelta(data, name, flatCharToNested({ name, outfit }))) {
                const e = findCharacterEntry(data, name), v = e ? entryVir(e) : null;
                if (v) { v.outfit_date = open.date; v.outfit_time = open.time || ''; stampEntryVir(e, v); }
                filled.push(name);
            }
            continue;
        }
        if (buildPicWearLine(vir) && !wearRowIsCategoryOnly(vir)) continue;
        if (only && !only.has(name.toLowerCase())) continue;
        let outfit = '';
        for (const prompt of prompts) { outfit = outfitFromPicSentence(prompt, name, vir); if (outfit) break; }
        if (outfit) {
            // A garment the room (PROPS) or the person's removed list holds is off the body, whatever the sentence says.
            const scene = findSceneEntry(data);
            const off = [...asPieceArray(vir.removed), ...splitProps(parseSceneEntry(scene?.content || '').props || '')];
            outfit = outfit.split(/\s*;\s*/).filter(p => p && !off.some(o => samePieceObject(o, p))).join('; ');
        }
        if (!outfit) continue;
        if (applyDelta(data, name, flatCharToNested({ name, outfit }))) filled.push(name);
    }
    if (!filled.length) return [];
    rebuildPicBlockEntry(data);
    await saveWorldInfo(worldName, data, true);
    msg.extra = msg.extra || {};
    msg.extra[EXT] = msg.extra[EXT] || {};
    msg.extra[EXT].outfitFromPic = filled;
    log(`outfit taken from the picture sentence: ${filled.join(', ')}`);
    return filled;
}
// Runs after a reply's packet is stored: measure this reply's pictures against the rows, keep the feedback for the next
// turn, refresh the depth-1 block. Returns the summary, or null when the reply had no pictures.
async function notePicDriftForMessage(msg, messageId, opts = {}) {
    const worldName = currentWorldName();
    if (!worldName) return null;
    const data = await loadWorldInfo(worldName);
    if (!data) return null;
    const open = openDayQuestion(data, messageId ?? null);
    const fresh = [...(opts.fresh || []), ...(open ? open.names : [])];
    const drift = measurePicDrift(msg, data, { fresh });
    const st = settings();
    if (drift) {
        const prevStreak = st.picDrift && st.picDrift.world === worldName ? (st.picDrift.streak || 0) : 0;
        const streak = drift.lines.length ? Math.min(DRIFT_STREAK_CAP, prevStreak + 1) : 0;
        // 6.11.0: GLM 5.1 pasted the wears lines in full only in the reply right after a drift line and shortened them
        // again one reply later (56% -> 100% -> 56%). After a wears drift, the two next clean replies keep one reminder.
        const prevHold = st.picDrift && st.picDrift.world === worldName ? (st.picDrift.hold || 0) : 0;
        const wearsDrift = drift.lines.some(l => /wears line|wears" sentence|clothes/.test(l));
        // 6.16.0: changed clothes end the reminder to keep pasting the old line.
        const hold = wearsDrift ? DRIFT_WEAR_HOLD : fresh.length ? 0 : drift.lines.length ? prevHold : Math.max(0, prevHold - 1);
        const lines = drift.lines.length || !prevHold || fresh.length ? drift.lines : [DRIFT_WEAR_HOLD_LINE];
        st.picDrift = { world: worldName, messageId, streak, hold, lines, summary: drift.summary };
        msg.extra = msg.extra || {};
        msg.extra[EXT] = msg.extra[EXT] || {};
        msg.extra[EXT].drift = drift.summary;
        saveSettingsDebounced();
        if (drift.lines.length) log(`pic drift (streak ${streak}): ${drift.lines.join(' | ')}`);
    } else if (st.picDrift?.world === worldName && st.picDrift.lines?.length) {
        // 6.10.0: a reply with no picture ends the old feedback (the block must not repeat last reply's lines); streak stays.
        st.picDrift = { ...st.picDrift, messageId, lines: [] };
        saveSettingsDebounced();
    }
    if (rebuildPicBlockEntry(data)) await saveWorldInfo(worldName, data, true);
    return drift ? drift.summary : null;
}
function emitVirParsed(payload) {
    const data = { at: Date.now(), ...payload };
    window.ff4VirLastParsed = data;
    try { eventSource.emit(VIR_EVENTS.PARSED, data); } catch (e) { warn('ff4-vir:parsed emit failed', e); }
}

// ============================================================================
// PROCESS SYNC PACKET — apply state to lorebook
// ============================================================================
async function processSyncPacket(sync) {
    if (isVirDisabledForChat()) return { upserted: [], warnings: [] };
    const worldName = currentWorldName();
    if (!worldName) throw new Error('No active chat id');
    // A packet that finishes after the user switched chats must not write
    // into the chat that is current by then.
    const chatAtStart = getCurrentChatId(), integrityAtStart = chat_metadata?.integrity;
    const chatSwitched = () => getCurrentChatId() !== chatAtStart || chat_metadata?.integrity !== integrityAtStart;
    const dropped = () => ({ worldName, upserted: [], warnings: ['chat changed while the VIR packet was being processed; packet dropped'] });
    const data = await ensureWorldLoaded(worldName);
    if (chatSwitched()) return dropped();
    const st = settings();
    const pinned = getPinnedSet(worldName);
    const upserted = [];
    // 6.16.0: the story moment before this packet and the one it brings (see stampOutfitDates).
    const sceneBefore = parseSceneEntry(findSceneEntry(data)?.content || '');
    const packetHasDate = storyDayNumber(sync.scene?.date) != null;
    const momentBefore = { date: sceneBefore.date, time: sceneBefore.time };
    const momentNow = packetHasDate ? { date: compactValue(sync.scene.date), time: compactValue(sync.scene.time) || '' } : momentBefore;
    const outfitSent = [];

    // Recall mechanism — schema 3 uses `recall[]`, schema 1/2 uses `recall_characters[]`
    const legacyRecall = !Array.isArray(sync.recall) && Array.isArray(sync.recall_characters);
    const recallList = Array.isArray(sync.recall) ? sync.recall
                     : Array.isArray(sync.recall_characters) ? sync.recall_characters : [];
    const turns = st.recallTurnsDefault || 8;
    const recallMap = recallForWrite(worldName);
    // Schema 3 recall[] holds continuity FACTS ("Sora's party hat is on the
    // table"), per the preset. Only an entry that is exactly a known
    // character's name re-activates that character; everything else is kept
    // as a fact in the Scene entry instead of being mistaken for a name.
    const knownNames = new Set(characterEntries(data).map(([, e]) => characterEntryName(e).toLowerCase()));
    const recallFacts = [];
    for (const raw of recallList) {
        const text = compactValue(raw);
        if (!text || VIR_NIL_RE.test(text)) continue;
        const name = canonicalizeName(text).canonical;
        if (legacyRecall || knownNames.has(name.toLowerCase())) {
            if (name) recallMap[name] = turns;
        } else {
            recallFacts.push(text);
        }
    }
    if (chatSwitched()) return dropped();
    saveVirData(worldName);
    const recallActive = new Set(Object.keys(recallMap));

    // ── Extract active character names from packet (no state storage) ──
    const packetActiveNames = new Set();
    // Schema 3: scene.active
    if (sync.scene?.active) {
        const actives = typeof sync.scene.active === 'string'
            ? sync.scene.active.split(/\s*,\s*/).filter(Boolean)
            : Array.isArray(sync.scene.active) ? sync.scene.active : [];
        for (const name of actives) packetActiveNames.add(name);
    }
    // Schema 1/2: scene_state.active_characters
    for (const name of sync.scene_state?.active_characters || []) packetActiveNames.add(name);
    // Cleanup any leftover state lorebook entries
    cleanupSceneStateEntry(data);

    // ── Characters: schema 3 (`characters[]` array) ──
    const createdNoOutfit = [];
    let skippedNameless = 0;
    if (Array.isArray(sync.characters)) {
        for (const char of sync.characters) {
            if (!char || !char.name) { skippedNameless++; continue; }
            const name = canonicalizeName(char.name).canonical;
            const vir = flatCharToNested(char);
            const sentOutfit = asPieceArray(vir.outfit).length > 0;
            let entry;
            // A "create" for a character we already track is a model slip, not
            // a reset: merge it, or it silently wipes every locked detail.
            if (char.action === 'update' || findCharacterEntry(data, name)) {
                entry = applyDelta(data, name, vir);
            } else {
                entry = upsertCharacter(data, name, { vir });
                // 6.12.0: only a person created without clothes may take them from this reply's picture sentence.
                if (entry && !asPieceArray(vir.outfit).length) createdNoOutfit.push(characterEntryName(entry));
            }
            if (entry) upserted.push(characterEntryName(entry));
            if (entry && sentOutfit) outfitSent.push(characterEntryName(entry));
        }
    }
    // Schema 1/2 backward compat: new_characters (object-keyed) + vir_delta (object-keyed)
    for (const [name, payload] of Object.entries(sync.new_characters || {})) {
        const e = upsertCharacter(data, name, payload);
        if (e) upserted.push(characterEntryName(e));
    }
    for (const [name, delta] of Object.entries(sync.vir_delta || {})) {
        const e = applyDelta(data, name, delta);
        if (e) upserted.push(characterEntryName(e));
    }

    // Active char names: from packet scene.active + new chars + recall.
    // Resolve each packet name to the stored card name (case, first-name alias)
    // so "margit" or "Margit Varga" still keeps the "Margit" card on-scene.
    const activeNames = new Set();
    for (const raw of packetActiveNames) {
        const hit = findCharacterEntry(data, raw);
        activeNames.add(hit ? characterEntryName(hit) : canonicalizeName(raw).canonical);
    }
    if (Array.isArray(sync.characters)) {
        for (const char of sync.characters) {
            if (char?.name && char.action !== 'update') activeNames.add(canonicalizeName(char.name).canonical);
        }
    }
    for (const name of Object.keys(sync.new_characters || {})) activeNames.add(name);
    for (const name of Object.keys(sync.vir_delta || {})) activeNames.add(name);

    // Auto-assign dialogue colors if missing
    assignDialogueColors(data);
    stampOutfitDates(data, outfitSent, momentNow, momentBefore.date ? momentBefore : momentNow);

    // Apply smart tier flags
    const combinedActive = new Set([...activeNames, ...recallActive]);
    setActiveFlags(data, combinedActive, pinned, recallActive);

    // Rebuild always-on entries
    rebuildRosterEntry(data);
    updateSceneEntry(data, sync, recallFacts);
    rebuildPicBlockEntry(data);     // 6.9.1: reconciles people against PROPS first
    ensureSchemaEntry(data);        // v6 §3.2: keep rules entry in sync with template-mode changes
    ensureRecoveryEntry(data);      // v6 §3.2: flip recovery entry constant based on miss count
    ensureFF4StateEntry(data);

    if (chatSwitched()) return dropped();
    await saveWorldInfo(worldName, data, true);
    await updateWorldInfoList();
    if (chatSwitched()) return dropped();
    await activateCurrentWorld();
    // v6 — injectVirState() removed. The lorebook is the single source of
    // truth; ST's native engine handles per-turn injection based on tier
    // flags and keyword matches.

    // Phase 3 — schema-mismatch / empty-packet feedback. If a packet had
    // the schema marker but produced zero usable characters, the AI is
    // emitting a malformed shape — tell the user clearly so they can fix
    // their preset rather than silently getting no tracking.
    const warnings = [];
    if (pendingIdentityNotes.length) {
        warnings.push(...uniqueClean(pendingIdentityNotes));
        pendingIdentityNotes = [];
    }
    if (skippedNameless > 0) {
        warnings.push(`${skippedNameless} character(s) skipped — missing "name" field`);
    }
    const sawCharsKey = Array.isArray(sync.characters) || sync.new_characters || sync.vir_delta;
    if (sawCharsKey && upserted.length === 0) {
        warnings.push('VIR packet parsed but produced 0 characters — check the preset vir schema (flat name-keyed objects, schema 3)');
    }
    return { worldName, upserted: uniqueClean(upserted), warnings, createdNoOutfit: uniqueClean(createdNoOutfit), outfitSent: uniqueClean(outfitSent) };
}

// ============================================================================
// PROCESS MESSAGE — parse VIR packets only (NO strip — that happens in GENERATION_ENDED)
// ============================================================================
async function processMessageData(messageId, textOverride = null) {
    const context = getContext();
    const message = context.chat?.[messageId];
    if (!message || message.is_user) return [];
    // 6.13.0: request 2's answer is read here without ever being part of the message text.
    const text = textOverride != null ? String(textOverride) : (message.mes || '');
    // Skip if no possible VIR content
    if (!text.includes('```vir') && !text.includes('<vir_sync') && !text.includes('"schema"')
        && !text.includes('"characters"') && !text.includes('"vir_delta"')
        && !text.includes('"scene_state"') && !text.includes('"new_characters"')
        && !text.includes('"scene"') && !text.includes('"states"')) return [];

    const packets = extractPackets(text);
    message.extra = message.extra || {};
    message.extra[EXT] = message.extra[EXT] || {};
    const processedHashes = new Set(message.extra[EXT].processed || []);

    const upsertedAll = new Set();
    const allWarnings = [];
    const processedRaw = [];
    processedRaw.createdNoOutfit = [];
    processedRaw.outfitSent = [];
    processedRaw.applied = 0;
    let newPackets = 0;

    try {
        for (const packet of packets) {
            const rawHash = hashString(packet.raw);
            if (processedHashes.has(rawHash) || processedHashes.has(packet.sig)) continue;
            let sync;
            try { sync = parsePacket(packet); }
            catch (e) {
                noteSyncStatus(`Packet parse failed: ${e.message}`, [`parse failed: ${e.message}`], true);
                // 6.11.0: the unreadable text is kept with the message (it used to be stripped and gone).
                message.extra[EXT].failedRaw = String(packet.raw || '').slice(0, 12000);
                processedHashes.add(rawHash); processedHashes.add(packet.sig);
                processedRaw.push(packet.raw); // Collect raw even on fail for stripping
                continue;
            }
            fillSceneClockFromHeader(sync, message.mes);    // 6.16.0: the reply header is the story date when the packet has none
            const result = await processSyncPacket(sync);
            (result.upserted || []).forEach(n => upsertedAll.add(n));
            (result.warnings || []).forEach(w => allWarnings.push(w));
            (result.createdNoOutfit || []).forEach(n => processedRaw.createdNoOutfit.push(n));
            (result.outfitSent || []).forEach(n => processedRaw.outfitSent.push(n));
            if (sync.salvaged) allWarnings.push('the scene part of the packet was unreadable: the people were stored, the scene stays as it was');
            processedHashes.add(rawHash); processedHashes.add(packet.sig);
            processedRaw.push(packet.raw); // Collect raw for surgical stripping
            // 6.12.0: the packet stays with the message (and so with its swipe) after the text is stripped, so the
            // state can follow an older swipe shown again, or be replayed, without asking the model.
            const keep = String(packet.raw || '');
            if (keep.length <= HISTORY_MAX_PACKET_CHARS) {
                const kept = Array.isArray(message.extra[EXT].packets) ? message.extra[EXT].packets : (message.extra[EXT].packets = []);
                if (!kept.includes(keep)) kept.push(keep);
            }
            sessionPacketCount++;
            newPackets++;
        }
        processedRaw.applied = newPackets;
        message.extra[EXT].processed = [...processedHashes];

        if (newPackets || upsertedAll.size) {
            const upNote = upsertedAll.size
                ? ` — tracked: ${[...upsertedAll].join(', ')}`
                : ' — no characters tracked';
            settings().sessionPacketCount = sessionPacketCount;
            const realProblems = allWarnings.filter(w => !INFO_WARNING_RE.test(String(w || '')));
            noteSyncStatus(`Synced ${newPackets} VIR packet(s)${upNote}`, allWarnings, realProblems.length > 0);
        }
        return processedRaw;
    } catch (e) {
        error('processMessageData failed', e);
        noteSyncStatus(`VIR sync failed: ${e.message}`, [`failed: ${e.message}`], true);
        return processedRaw;
    }
}

// ============================================================================
// 6.12.0 — PER-MESSAGE BACKUP
// ============================================================================
// Until now a reply's packet was applied on top of whatever was stored and nothing could take it back: every swipe of
// one message stacked its packet on the previous swipe's state (8 swipes in the Neha chat, 2026-11-21), a regenerate
// kept the rejected reply's changes, and a branch started from the parent chat's future. The chat now carries a small
// history in chat_metadata.ff4VirHistory (it travels with the chat and its branches and survives a lorebook reset):
//   snaps[] : { id, mid, at, state }   the lorebook state just BEFORE message `id`'s packet was applied
//   tip     : { applied, state }       the state after the newest applied message
//   blobs   : shared content store; a person who did not change costs nothing in the next snap
// One primitive, historyRewindTo(id), restores a snap and drops it and the later ones. The message is then applied
// again by the normal packet path (a new swipe, a regenerate), from its stored packets (an older swipe), or not at all
// (a delete). Replies from before 6.12 have no snap and behave as before.
const HISTORY_KEY = 'ff4VirHistory';
const HISTORY_MAX_SNAPS = 20;
const HISTORY_MAX_BLOB_CHARS = 120000;
const HISTORY_MAX_PACKET_CHARS = 16000;
let _virLock = Promise.resolve();
/** Runs one VIR lorebook change at a time (generation end, swipe, delete, rewind). Never call it from inside itself. */
function withVirLock(fn) {
    const run = _virLock.then(() => fn());
    _virLock = run.then(() => {}, () => {});
    return run;
}
function historyOn() { return settings().history !== false && !isVirDisabledForChat(); }
function virHistory(create = false) {
    if (!getCurrentChatId() || !chat_metadata) return null;
    let h = chat_metadata[HISTORY_KEY];
    if (!h || typeof h !== 'object' || h.v !== 1) {
        if (!create) return null;
        h = chat_metadata[HISTORY_KEY] = { v: 1, owner: chat_metadata.integrity || '', world: currentWorldName() || '', blobs: {}, snaps: [], applied: -1, tip: null };
    }
    if (!h.blobs || typeof h.blobs !== 'object') h.blobs = {};
    if (!Array.isArray(h.snaps)) h.snaps = [];
    if (!Number.isFinite(h.applied)) h.applied = -1;
    return h;
}
function historyPutBlob(h, value) {
    const json = JSON.stringify(value);
    const base = hashString(json);
    // hashString is 32 bits: a different content under the same hash gets a suffix.
    for (let n = 0; n < 64; n++) {
        const key = n ? `${base}_${n}` : base;
        if (!(key in h.blobs)) { h.blobs[key] = JSON.parse(json); return key; }
        if (JSON.stringify(h.blobs[key]) === json) return key;
    }
    const key = `${base}_${Date.now().toString(36)}`;
    h.blobs[key] = JSON.parse(json);
    return key;
}
function historyStateOf(h, data, worldName) {
    const people = {};
    for (const [uid, entry] of characterEntries(data || {})) {
        if (!/^VIR:\s*/i.test(String(entry.comment || ''))) continue;
        people[uid] = historyPutBlob(h, {
            uid: Number.isFinite(Number(entry.uid)) ? Number(entry.uid) : Number(uid), comment: entry.comment, key: [...(entry.key || [])],
            constant: !!entry.constant, order: entry.order, depth: entry.depth, disable: !!entry.disable, vir: entryVir(entry),
        });
    }
    const scene = data ? findSceneEntry(data) : null;
    const cv = chatVirData(worldName);
    const drift = settings().picDrift && settings().picDrift.world === worldName ? settings().picDrift : null;
    return {
        people,
        scene: scene ? historyPutBlob(h, { content: String(scene.content || '') }) : null,
        side: historyPutBlob(h, { recall: cv?.recall || {}, pinned: cv?.pinned || [], drift }),
    };
}
/** Writes a stored state back into the lorebook data (no save). False when a blob is missing. */
function historyRestoreState(h, data, state, worldName) {
    if (!state || !data) return false;
    const blobs = Object.values(state.people || {}).map(k => h.blobs[k]);
    if (blobs.some(b => !b) || (state.scene && !h.blobs[state.scene])) return false;
    const entries = getEntries(data);
    const wanted = new Set(blobs.map(b => b.comment));
    // People the story did not have at that point (a hallucinated extra, a person a rejected reply created) go.
    // Only this extension's own cards: the same book can hold Memory Books entries.
    for (const [uid, entry] of characterEntries(data)) {
        if (/^VIR:\s*/i.test(String(entry.comment || '')) && isManagedVirEntry(entry) && !wanted.has(entry.comment)) delete entries[uid];
    }
    for (const b of blobs) {
        const name = String(b.comment).replace(/^VIR:\s*/i, '').trim();
        let entry = entries[b.uid] && entries[b.uid].comment === b.comment ? entries[b.uid] : Object.values(entries).find(e => e && e.comment === b.comment);
        if (!entry) {
            const uid = entries[b.uid] ? nextUid(data) : b.uid;
            entry = enforceVirRecursionFlags(makeEntry({ uid, key: b.key, comment: b.comment, content: '', constant: b.constant, order: b.order, depth: b.depth, position: 4 }));
            entries[uid] = entry;
        }
        const vir = structuredClone(b.vir || {});
        entry.key = [...(b.key || [name])];
        entry.constant = !!b.constant;
        if (b.order !== undefined) entry.order = b.order;
        if (b.depth !== undefined) entry.depth = b.depth;
        entry.disable = !!b.disable;
        entry.content = characterContent(name, { vir });
        stampEntryVir(entry, vir);
    }
    const scene = findSceneEntry(data);
    const sceneBlob = state.scene ? h.blobs[state.scene] : null;
    if (sceneBlob) {
        if (scene) scene.content = sceneBlob.content;
        else {
            const uid = nextUid(data);
            entries[uid] = enforceVirRecursionFlags(makeEntry({
                uid, key: ['VIR_SCENE'], comment: SCENE_ENTRY_COMMENT, content: sceneBlob.content, constant: true,
                order: TIER.ACTIVE.order + 1, depth: TIER.ACTIVE.depth, position: 4, excludeRecursion: true, preventRecursion: true,
            }));
        }
    } else if (scene) {
        for (const [uid, entry] of Object.entries(entries)) if (entry === scene) delete entries[uid];
    }
    const side = state.side ? h.blobs[state.side] : null;
    if (side) {
        const cv = chatVirData(worldName);
        if (cv) { cv.recall = structuredClone(side.recall || {}); cv.pinned = [...(side.pinned || [])]; }
        const st = settings();
        if (side.drift) st.picDrift = structuredClone(side.drift);
        else if (st.picDrift && st.picDrift.world === worldName) st.picDrift = { world: worldName, messageId: -1, streak: 0, hold: 0, lines: [], summary: null };
        saveSettingsDebounced();
    }
    rebuildRosterEntry(data);
    rebuildPicBlockEntry(data);
    return true;
}
function historyTrim(h) {
    h.snaps.sort((a, b) => a.id - b.id);
    while (h.snaps.length > HISTORY_MAX_SNAPS) h.snaps.shift();
    const collect = () => {
        const used = new Set();
        for (const s of [...h.snaps.map(x => x.state), h.tip?.state]) {
            if (!s) continue;
            Object.values(s.people || {}).forEach(k => used.add(k));
            if (s.scene) used.add(s.scene);
            if (s.side) used.add(s.side);
        }
        for (const k of Object.keys(h.blobs)) if (!used.has(k)) delete h.blobs[k];
    };
    collect();
    while (h.snaps.length > 1 && JSON.stringify(h.blobs).length > HISTORY_MAX_BLOB_CHARS) { h.snaps.shift(); collect(); }
    // Stored packets older than the oldest backup can never be replayed.
    const oldest = h.snaps.length ? h.snaps[0].id : Infinity;
    const chat = getContext().chat || [];
    for (let j = 0; j < Math.min(oldest, chat.length); j++) {
        const ext = chat[j]?.extra?.[EXT];
        if (ext?.packets) delete ext.packets;
    }
}
function historyMid(msg) {
    msg.extra = msg.extra || {};
    msg.extra[EXT] = msg.extra[EXT] || {};
    if (!msg.extra[EXT].mid) msg.extra[EXT].mid = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    return msg.extra[EXT].mid;
}
async function historyWorldData(worldName) {
    try { return (await loadWorldInfo(worldName)) || null; } catch { return null; }
}
/** Stores the current lorebook state as "before message i". Caller holds the lock. */
async function historyCapture(h, i, msg) {
    const worldName = currentWorldName();
    if (!worldName) return null;
    const data = await historyWorldData(worldName);
    h.snaps = h.snaps.filter(s => s.id < i);
    const snap = { id: i, mid: historyMid(msg), at: Date.now(), state: historyStateOf(h, data || { entries: {} }, worldName) };
    h.snaps.push(snap);
    return snap;
}
/** Restores the state before message `id` and drops that backup and the later ones. Caller holds the lock. */
async function historyRewindTo(id) {
    const h = virHistory();
    const snap = h?.snaps.find(s => s.id === id);
    if (!snap) return false;
    const worldName = currentWorldName();
    if (!worldName) return false;
    const chatAtStart = getCurrentChatId();
    const data = await ensureWorldLoaded(worldName);
    if (getCurrentChatId() !== chatAtStart) return false;
    if (!historyRestoreState(h, data, snap.state, worldName)) { warn(`VIR backup for message ${id} is incomplete; state left as it is`); return false; }
    await saveWorldInfo(worldName, data, true);
    h.snaps = h.snaps.filter(s => s.id < id);
    h.applied = id - 1;
    h.tip = { applied: id - 1, state: snap.state };
    historyTrim(h);
    saveVirData(worldName);
    saveMetadataDebounced();
    log(`VIR state rewound to before message ${id}`);
    return true;
}
/** Applies the packets a message stored when it was first parsed (an older swipe shown again, a replay). */
async function historyApplyStored(i, msg) {
    const ext = msg?.extra?.[EXT];
    if (!ext?.packets?.length || ext.skipped) return 0;
    let applied = 0;
    const created = [], fresh = [];
    for (const raw of ext.packets) {
        for (const packet of extractPackets(String(raw || ''))) {
            let sync;
            try { sync = parsePacket(packet); } catch { continue; }
            fillSceneClockFromHeader(sync, msg.mes);
            const result = await processSyncPacket(sync);
            (result.createdNoOutfit || []).forEach(n => created.push(n));
            (result.outfitSent || []).forEach(n => fresh.push(n));
            applied++;
        }
    }
    if (applied) {
        try { fresh.push(...await fillOutfitFromPics(msg, { created, fresh, messageId: i })); } catch (e) { warn('outfit from pic:', e); }
        try { await notePicDriftForMessage(msg, i, { fresh }); } catch (e) { warn('pic drift:', e); }
    }
    return applied;
}
async function historySetTip(h, applied) {
    const worldName = currentWorldName();
    const data = worldName ? await historyWorldData(worldName) : null;
    if (data) h.tip = { applied, state: historyStateOf(h, data, worldName) };
    historyTrim(h);
    saveMetadataDebounced();
}
/** A branch or copied chat arrives with its parent's history and (often) its parent's lorebook: give it its own book
 *  at the branch point. Runs at the first visible generation, after other extensions finished their own copying. */
async function historyAdoptChat() {
    const h = virHistory();
    if (!h) return;
    const integrity = chat_metadata?.integrity || '';
    let worldName = currentWorldName();
    if (!worldName) return;
    if (!h.owner || h.owner === integrity) { h.owner = integrity; h.world = worldName; return; }
    const len = (getContext().chat || []).length;
    if (worldName === h.world && isVirWorldName(worldName) && !isUsingMergedChatLore()) {
        const own = `${WORLD_PREFIX}${safeNamePart(getCurrentChatId())}-${hashString(integrity || getCurrentChatId())}`;
        if (own !== worldName) {
            const data = await historyWorldData(worldName);
            if (data && !(world_names || []).includes(own)) {
                await saveWorldInfo(own, structuredClone(data), true);
                await updateWorldInfoList();
            }
            if ((world_names || []).includes(own)) {
                chat_metadata[WI_METADATA_KEY] = own;
                const cv = chat_metadata[CHAT_VIR_KEY];
                if (cv && typeof cv === 'object') cv.world = own;
                worldName = own;
                log(`branch: own VIR lorebook "${own}"`);
            }
        }
    }
    h.owner = integrity;
    h.world = worldName;
    // The state the story had at this chat's last message: the backup of the first message this chat does not
    // have, else the newest state the parent had when the copy was made.
    const ahead = h.snaps.filter(s => s.id >= len).sort((a, b) => a.id - b.id)[0];
    const target = ahead ? ahead.state : (h.tip && h.tip.applied < len ? h.tip.state : null);
    h.snaps = h.snaps.filter(s => s.id < len);
    if (target) {
        const data = await ensureWorldLoaded(worldName);
        if (historyRestoreState(h, data, target, worldName)) {
            await saveWorldInfo(worldName, data, true);
            h.applied = Math.min(h.applied, len - 1);
            h.tip = { applied: h.applied, state: target };
            log(`branch: VIR state set to this chat's last message (${len - 1})`);
        }
    }
    historyTrim(h);
    rememberWorldChat(worldName);
    saveMetadataDebounced();
    try { await activateCurrentWorld(); } catch (e) { warn('activate after branch:', e); }
}
/** GENERATION_STARTED, visible generations only: a new swipe or a regenerate first takes the old reply's changes back,
 *  so the new reply's prompt is built from the state before it. */
async function historyOnGenerationStart(type) {
    await historyAdoptChat();
    if (type !== 'swipe' && type !== 'regenerate') return;
    const h = virHistory();
    if (!h) return;
    const chat = getContext().chat || [];
    const i = chat.length - 1;
    const msg = chat[i];
    if (!msg || msg.is_user || msg.is_system) return;
    const snap = h.snaps.find(s => s.id === i);
    const mid = msg.extra?.[EXT]?.mid;
    if (!snap || (mid && mid !== snap.mid)) return;
    if (!(await historyRewindTo(i))) return;
    // A new swipe starts as a copy of the old one: its stored packets and hashes must not ride into the new swipe.
    if (type === 'swipe') { msg.extra = msg.extra || {}; msg.extra[EXT] = { mid: snap.mid }; }
}
/** GENERATION_ENDED, before the reply's packet is applied. */
async function historyBeforeApply(i, msg, type) {
    const h = virHistory(true);
    h.owner = h.owner || chat_metadata?.integrity || '';
    h.world = currentWorldName() || h.world;
    let snap = h.snaps.find(s => s.id === i);
    const mid = msg.extra?.[EXT]?.mid;
    if (snap && mid && snap.mid !== mid) { h.snaps = h.snaps.filter(s => s.id < i); snap = null; }
    if (snap) { historyMid(msg); msg.extra[EXT].mid = snap.mid; return h; }
    // No backup yet: take one unless this message's packet is already in the stored state (a continue of an old reply,
    // a failed generation that left an old reply last).
    if (type !== 'continue' && h.applied < i) await historyCapture(h, i, msg);
    return h;
}
/** GENERATION_ENDED, after the packet, the picture fill and the drift measurement. */
async function historyAfterApply(h, i, msg, appliedNow) {
    if (h.applied < i && h.snaps.some(s => s.id === i)) {
        // A stopped or failed swipe falls back to the swipe shown before; its state was taken back at generation start.
        if (!appliedNow) await historyApplyStored(i, msg);
        h.applied = i;
    }
    await historySetTip(h, h.applied);
}
/** MESSAGE_SWIPED to a swipe that already exists: the state follows the swipe on screen. */
async function historyOnSwiped(mesId) {
    if (!historyOn()) return;
    const chat = getContext().chat || [];
    const i = Number(mesId);
    const msg = chat[i];
    if (!msg || msg.is_user || msg.is_system) return;
    if (Array.isArray(msg.swipes) && Number(msg.swipe_id) >= msg.swipes.length) return; // a new swipe: generation start handles it
    const h = virHistory();
    const snap = h?.snaps.find(s => s.id === i);
    const ext = msg.extra?.[EXT];
    if (!snap || !ext?.mid) return; // a swipe from before 6.12 kept no packet: the state stays as it is
    if (!(await historyRewindTo(i))) return;
    ext.mid = snap.mid;
    await historyCapture(h, i, msg);
    await historyApplyStored(i, msg);
    h.applied = i;
    await historySetTip(h, i);
    try { renderCharacterList(); updateStatus(); } catch { /* panel not open */ }
}
/** MESSAGE_DELETED: when the deleted tail held applied replies, the state goes back to before the first of them. */
async function historyOnDeleted() {
    if (!historyOn()) return;
    const h = virHistory();
    if (!h) return;
    const chat = getContext().chat || [];
    // 6.14.0: "applied up to" never points past the end of the chat (several messages deleted at once left it there,
    // and a reply written at that index then got no backup).
    const clamp = () => { if (h.applied > chat.length - 1) { h.applied = chat.length - 1; if (h.tip) h.tip.applied = h.applied; saveMetadataDebounced(); } };
    clamp();
    if (!h.snaps.length) return;
    h.snaps.sort((a, b) => a.id - b.id);
    const valid = s => chat[s.id] && !chat[s.id].is_user && chat[s.id].extra?.[EXT]?.mid === s.mid;
    const firstBad = h.snaps.find(s => !valid(s));
    if (!firstBad) return;
    if (firstBad.id >= chat.length) {
        await historyRewindTo(firstBad.id);
        clamp();
        try { renderCharacterList(); updateStatus(); } catch { /* panel not open */ }
    } else {
        // A message in the middle was deleted: later indexes moved, their backups no longer name their message.
        h.snaps = h.snaps.filter(s => s.id < firstBad.id);
        historyTrim(h);
        saveMetadataDebounced();
    }
}
/** Manual: take back message `target`'s changes (default: the newest backed-up reply). With replay, the stored packets
 *  of the later replies are applied again, so only that one reply is skipped. */
async function virRewind(target, { replay = true } = {}) {
    const h = virHistory();
    const chat = getContext().chat || [];
    if (!h?.snaps.length) return { ok: false, reason: 'no VIR backup in this chat yet (backups start with replies written under 6.12)' };
    h.snaps.sort((a, b) => a.id - b.id);
    const id = target === undefined || target === null || target === '' ? h.snaps[h.snaps.length - 1].id : Number(target);
    if (!h.snaps.some(s => s.id === id)) return { ok: false, reason: `no VIR backup for message ${target}; backed-up replies: ${h.snaps.map(s => s.id).join(', ')}` };
    const later = [];
    for (let j = id + 1; j < chat.length; j++) if (chat[j] && !chat[j].is_user && !chat[j].is_system && chat[j].extra?.[EXT]?.packets?.length && !chat[j].extra[EXT].skipped) later.push(j);
    if (!(await historyRewindTo(id))) return { ok: false, reason: `the backup for message ${id} could not be restored` };
    if (chat[id]?.extra?.[EXT]) chat[id].extra[EXT].skipped = true;
    let replayed = 0;
    if (replay) {
        for (const j of later) {
            await historyCapture(h, j, chat[j]);
            if (await historyApplyStored(j, chat[j])) replayed++;
            h.applied = j;
        }
    }
    await historySetTip(h, h.applied);
    try { getContext().saveChat(); } catch { /* ignore */ }
    try { renderCharacterList(); updateStatus(); } catch { /* panel not open */ }
    return { ok: true, id, replayed };
}

/**
 * GENERATION_ENDED handler — matches RPG HUD's pattern:
 * Find the last AI message, parse VIR data from it, strip msg.mes, save chat.
 * This fires ONCE after the full AI response, so it's safe to modify msg.mes
 * and saveChat() here — ComfyUI image injection happens separately.
 */
// Set by GENERATION_STARTED for a visible chat reply; quiet/dry-run/impersonate
// generations also end with GENERATION_ENDED but can never carry a vir packet.
let _missEligibleGeneration = false;
// ============================================================================
// 6.13.0 — TWO-REQUEST MODE ("story first, pictures second")
// ============================================================================
// One reply used to carry the story, two picture prompts and the VIR packet, under about 10k tokens of rules. With
// Reply mode "two" the selected preset is the paired story preset (no pic law, no VIR schema): the reply holds prose
// and bare <pic> markers. After it ends, request 2 (pic-pass.js) gets the picture rules, the stored rows and that
// reply, and answers with the packet and one <pic prompt> per marker. The packet goes through the normal packet path
// (backup, swipe replay, /vir-rewind all work); the tags are placed word for word at the markers.
const TWO_PASS_DEFAULT_PAIRS = [{ one: 'Krea2 - V6 Compact KREA2 PIC VIR', two: 'Krea2 - V6 TwoPass RP', pic: 'Krea2 - V6 TwoPass PIC' }];
function twoPassPairs() { const p = settings().twoPass?.pairs; return Array.isArray(p) && p.length ? p : TWO_PASS_DEFAULT_PAIRS; }
function replyMode() { return settings().replyMode === 'two' ? 'two' : 'one'; }
function activePresetName() { try { return String(getContext()?.chatCompletionSettings?.preset_settings_openai || ''); } catch { return ''; } }
function isToolCard() {
    try { const c = getContext(); const ch = c.characters?.[c.characterId]; return /^\s*\[TOOL MODE\]/i.test(String(ch?.data?.system_prompt || ch?.system_prompt || '')); } catch { return false; }
}
/** The pair in force: Reply mode "two", the paired story preset selected, VIR on for this chat, not a picture-tool card. */
function twoPassPair() {
    if (replyMode() !== 'two' || settings().enabled !== true || isVirDisabledForChat() || isToolCard()) return null;
    const name = activePresetName();
    return twoPassPairs().find(p => p.two === name) || null;
}
function twoPassActive() { return !!twoPassPair(); }
/** The Reply mode is the source of truth: the selected preset is swapped to its pair when it disagrees. */
async function applyReplyMode() {
    const name = activePresetName();
    const two = replyMode() === 'two';
    const pair = twoPassPairs().find(p => (two ? p.one : p.two) === name);
    if (!pair) return false;
    const want = two ? pair.two : pair.one;
    try {
        const pm = getContext().getPresetManager?.('openai');
        const value = pm?.findPreset?.(want);
        if (value === undefined || value === null || value === '') { warn(`Reply mode: preset "${want}" not found (press Ctrl+F5 once after the presets were built)`); return false; }
        await pm.selectPreset(value);
        log(`Reply mode ${replyMode()}: preset "${want}" selected`);
        return true;
    } catch (e) { warn('Reply mode: preset switch failed', e?.message || e); return false; }
}
async function setReplyMode(mode) {
    settings().replyMode = mode === 'two' ? 'two' : 'one';
    saveSettingsDebounced();
    if (replyMode() === 'one') { picPass.cancel('mode changed'); passLineShow('', { kind: 'idle' }); }
    await applyReplyMode();
    if (twoPassActive()) clearVirContract();
    reconcileSoon('mode changed', 900);
    try { await updateStatus(); } catch { /* panel not built yet */ }
    return replyMode();
}

// Prompt-time copies only (lorebook files keep every row): the story request gets no picture block, no packet
// reminders and no rows that only matter to the picture writer.
const TWO_PASS_DROP_ENTRIES = new Set([PICBLOCK_ENTRY_COMMENT, RECOVERY_ENTRY_COMMENT, RULES_ENTRY_COMMENT]);
const TWO_PASS_DROP_ROW_RE = /^\s*(?:PIC_(?:ROLE|WEAR|BARE|TAG|LOOK_SHORT)|LOOK_NEEDED|SOURCE_NEEDED|VOICE_NEEDED|TONE_NEEDED|CANON_TAG|LAST_SHOT):/;
const TWO_PASS_SCENE_USE = 'USE: TONE = the story\'s feel, kept in narration and spoken lines; SETTING = the room; PROPS = objects at their places; LIGHT = the light; POSITION/STACK = where everyone is; FACT = open continuity.';
function applyTwoPassFilter(lists) {
    let changed = 0;
    for (const list of (Array.isArray(lists) ? lists : []).filter(Array.isArray)) {
        for (let i = list.length - 1; i >= 0; i--) {
            const e = list[i];
            if (!e) continue;
            if (TWO_PASS_DROP_ENTRIES.has(e.comment)) { list.splice(i, 1); changed++; continue; }
            if (typeof e.content !== 'string') continue;
            const isScene = e.comment === SCENE_ENTRY_COMMENT;
            if (!isScene && e.comment !== 'FF4 VIR Roster' && !/^\s*\[ACTIVE VIR:/.test(e.content)) continue;
            const next = e.content.split('\n')
                .filter(l => !TWO_PASS_DROP_ROW_RE.test(l) && !/^PIC rows are copied into pictures/.test(l.trim()) && !/^USE: put a long-absent name in recall/.test(l.trim()))
                .map(l => (isScene && /^USE: /.test(l) ? TWO_PASS_SCENE_USE : l))
                .join('\n');
            if (next !== e.content) { list[i] = { ...e, content: next }; changed++; }
        }
    }
    return changed;
}

/** System text of request 2: the enabled slots of the rules preset, in its prompt order. */
function picPassRules(pair) {
    const ctx = getContext();
    const preset = ctx.getPresetManager?.('openai')?.getCompletionPresetByName?.(pair.pic);
    if (!preset) throw new Error(`rules preset "${pair.pic}" not found (press Ctrl+F5 once after it was built)`);
    const order = (preset.prompt_order || []).find(o => String(o.character_id) === '100001')?.order || preset.prompt_order?.[0]?.order || [];
    const parts = [];
    for (const it of order) {
        if (!it?.enabled) continue;
        const p = (preset.prompts || []).find(x => x.identifier === it.identifier);
        if (!p || p.marker || !String(p.content || '').trim()) continue;
        parts.push(typeof ctx.substituteParams === 'function' ? ctx.substituteParams(p.content) : p.content);
    }
    if (!parts.length) throw new Error(`rules preset "${pair.pic}" has no enabled slots`);
    return parts.join('\n\n').trim();
}
/** Who the people are: the card(s) and the persona (request 2 needs them to create a person who has no rows yet).
 *  6.14.0: in a group chat every enabled member's card is sent (before, a group had no card text at all). */
function picPassCard() {
    const ctx = getContext();
    const sub = t => { try { return typeof ctx.substituteParams === 'function' ? ctx.substituteParams(String(t || '')) : String(t || ''); } catch { return String(t || ''); } };
    const cardOf = (ch, limit) => {
        const d = ch.data || ch;
        const out = [`CHARACTER CARD: ${ch.name || d.name || ''}`];
        if (d.description || ch.description) out.push(sub(d.description || ch.description));
        if (d.personality || ch.personality) out.push(`Personality: ${sub(d.personality || ch.personality)}`);
        if (d.scenario || ch.scenario) out.push(`Scenario: ${sub(d.scenario || ch.scenario)}`);
        return out.join('\n').slice(0, limit);
    };
    const parts = [];
    let group = null;
    try { group = ctx.groupId ? (ctx.groups || []).find(g => String(g.id) === String(ctx.groupId)) : null; } catch { group = null; }
    if (group) {
        const off = new Set(group.disabled_members || []);
        const members = (group.members || []).filter(a => !off.has(a)).map(a => (ctx.characters || []).find(c => c.avatar === a)).filter(Boolean);
        const each = Math.max(1500, Math.floor(14000 / Math.max(1, members.length)));
        for (const ch of members) parts.push(cardOf(ch, each));
    } else {
        const ch = ctx.characters?.[ctx.characterId];
        if (ch) parts.push(cardOf(ch, 14000));
    }
    const persona = String(power_user?.persona_description || '').trim();
    parts.push(`PLAYER: ${ctx.name1 || name1 || 'the player'}${persona ? `\n${sub(persona)}` : ' (no persona text)'}`);
    return parts.join('\n\n').slice(0, 16000);
}
/** A stored card as request 2 gets it: a row whose text the picture block already carries word for word is left out
 *  (the block is in the same message, a second copy only costs tokens). */
function picPassTrimCard(card, picBlock) {
    if (settings().twoPass?.trimCards === false || !picBlock) return card;
    return String(card || '').split('\n').filter((l) => {
        const m = l.match(/^\s*[A-Z][A-Z0-9_ ]{1,30}:\s*(.+)$/);
        if (!m) return true;
        const v = m[1].trim();
        return !(v.length >= 24 && picBlock.includes(v));
    }).join('\n');
}
/** The stored state as it is before the reply: the picture block, the scene and the cards of the people involved. */
async function picPassState(j) {
    const worldName = currentWorldName();
    const data = worldName ? await loadWorldInfo(worldName) : null;
    if (!data) return { picBlock: '', scene: '', cards: [] };
    const chat = getContext().chat || [];
    let hay = String(j?.msg?.mes || '');
    for (let i = (j?.index ?? chat.length) - 1; i >= 0; i--) if (chat[i]?.is_user) { hay += `\n${chat[i].mes || ''}`; break; }
    hay = hay.toLowerCase();
    const picBlock = buildPicBlockContent(data, { replyWritten: true });    // 6.16.0: the reply's own date decides the clothes line
    const cards = [];
    for (const [, entry] of characterEntries(data)) {
        if (!entry || entry.disable) continue;
        const name = characterEntryName(entry);
        if (!name) continue;
        const first = name.split(/\s+/)[0].toLowerCase();
        if (entry.constant || hay.includes(name.toLowerCase()) || (first.length > 2 && hay.includes(first))) cards.push(picPassTrimCard(String(entry.content || ''), picBlock));
        if (cards.length >= 8) break;
    }
    return { picBlock, scene: String(findSceneEntry(data)?.content || ''), cards };
}
function picPassChatId() { try { return getContext().chatId ?? getCurrentChatId(); } catch { return getCurrentChatId(); } }
const passSleep = ms => new Promise(r => setTimeout(r, ms));
/** Is SillyTavern writing a reply right now? (set by deactivateSendButtons, cleared by activateSendButtons) */
function stGenerating() { try { return document.body?.dataset?.generating === 'true'; } catch { return false; } }

// ── 6.14.0 (2026-11-27) — life cycle rebuilt after the first real use ("buggy as hell"). One reconcile step looks at
// the last reply after every event that can change it; the wait of the next message moved from GENERATION_STARTED
// (message not yet shown, no Stop button) to the generation interceptor (message shown, Stop works).
let _mainGenEndedAt = 0;
let _genStopped = false;
let _genStartLen = 0;        // chat length when the running visible generation started
let _sendWaiting = false;    // a generation is held in the interceptor until request 2 is applied
let _holdStop = false;       // Stop was pressed during that hold
let _passPlanned = false;    // a reply has ended and request 2 is about to start (closes the gap before picPass.busy())
let _planDropped = false;    // the reply of that plan was swiped, regenerated or deleted before request 2 started
function picPassPending() { return _passPlanned || picPass.busy(); }

/** Request 2's answer, applied under the write lock. */
async function applyPicPassLocked(j, parsed) {
    const context = getContext();
    const i = j.index;
    const msg = context.chat?.[i];
    const stale = () => !msg || msg !== j.msg || picPassChatId() !== j.chatId || (Number(msg.swipe_id) || 0) !== j.swipeId
        || msg.extra?.[EXT]?.picPass?.token !== j.token || j.abort.signal.aborted;
    if (stale()) return { ok: false, stale: true, cancelled: true, reason: 'the reply changed while request 2 was running; its answer was dropped' };
    // A second run for the same reply (missing pictures, text added with Continue) read the state as the first run
    // left it, so its update is applied on top of it. Nothing is rewound: a swipe, regenerate or delete still goes
    // back to the backup taken before the first run, and a replay applies the stored updates in order.
    // The model's own tags, word for word, at the open markers. A marker without a tag stays.
    const placed = j.packetOnly ? { mes: msg.mes, placed: 0, left: countMarkers(msg.mes), unused: 0 } : placeTags(msg.mes, parsed.tags);
    msg.mes = placed.mes;
    let hist = null;
    if (historyOn()) { try { hist = await historyBeforeApply(i, msg, 'normal'); } catch (e) { warn('VIR backup (before, request 2):', e?.message || e); } }
    let processedRaw = [];
    if (parsed.packetText) { try { processedRaw = await processMessageData(i, parsed.packetText) || []; } catch (e) { error('request 2 packet:', e); } }
    const st = settings();
    if (processedRaw.length && (st.consecutiveMisses || 0) > 0) { st.consecutiveMisses = 0; saveSettingsDebounced(); }
    let drift = null;
    const fresh = [...(processedRaw.outfitSent || [])];
    try { fresh.push(...await fillOutfitFromPics(msg, { created: processedRaw.createdNoOutfit || [], fresh, messageId: i })); } catch (e) { warn('outfit from pic:', e); }
    try { drift = await notePicDriftForMessage(msg, i, { fresh }); } catch (e) { warn('pic drift:', e); }
    if (hist) { try { await historyAfterApply(hist, i, msg, processedRaw.applied || 0); } catch (e) { warn('VIR backup (after, request 2):', e?.message || e); } }
    // The swipe on screen may have changed while the packet was applied: the result belongs to the swipe it was made for.
    if ((Number(msg.swipe_id) || 0) !== j.swipeId || context.chat?.[i] !== msg) {
        return { ok: false, stale: true, cancelled: true, reason: 'the reply changed while request 2 was being applied' };
    }
    msg.extra = msg.extra || {};
    msg.extra[EXT] = msg.extra[EXT] || {};
    msg.extra[EXT].picPass = { token: j.token, done: true, at: Date.now(), placed: placed.placed, left: placed.left, packets: processedRaw.length };
    try { syncMesToSwipe(i); } catch (e) { warn('swipe sync failed:', e?.message || e); }
    try { if (!picPassEditOpen(i)) context.updateMessageBlock?.(i, msg); } catch (e) { warn('re-render failed:', e?.message || e); }
    try { await context.saveChat?.(); } catch (e) { warn('saveChat failed:', e); }
    emitVirParsed({ messageId: i, swipeId: j.swipeId, packets: processedRaw.length, eligible: true, drift, picPass: true });
    return { ok: true, placed: placed.placed, left: placed.left, removed: 0, unused: placed.unused, packets: processedRaw.length, packetOnly: !!j.packetOnly };
}
function picPassEditOpen(i) {
    try { return !!document.querySelector?.(`#chat .mes[mesid="${i}"] #curEditTextarea`); } catch { return false; }
}

// ── The status line above the message box ──
let _passLine = null;
let _passTimer = null;
let _passHide = null;
let _passSince = 0;
let _passState = { kind: 'idle', text: '' };
function passLineEl() {
    try {
        if (typeof document === 'undefined') return null;
        if (_passLine && _passLine.isConnected) return _passLine;
        const host = document.getElementById('form_sheld');
        if (!host || typeof host.insertBefore !== 'function') return null;
        const el = document.createElement('div');
        el.id = 'ff4_pic_pass_line';
        el.className = 'ff4-pic-pass-line';
        try {
            const txt = document.createElement('span');
            const x = document.createElement('span');
            x.className = 'ff4-pic-pass-cancel';
            x.textContent = '✕ cancel';
            x.title = 'Stop request 2 now. Nothing is written: the reply keeps its picture positions and the VIR rows stay as they are. A message that waits is sent at once. You can write the pictures later from this line.';
            x.style.display = 'none';
            el.append(txt, x);
            el._txt = txt; el._x = x;
        } catch { /* plain line without a cancel part */ }
        el.addEventListener('click', async (ev) => {
            if (el._x && ev?.target === el._x) { ev.stopPropagation?.(); picPassUserCancel(); return; }
            if (el.dataset.retry !== '1') return;
            el.dataset.retry = '';
            const r = await picPassRetry();
            if (!r?.ok && r?.reason && !r.ms) passLineShow(r.reason, { kind: 'failed', warn: true, retry: true });
        });
        host.insertBefore(el, host.firstChild);
        return (_passLine = el);
    } catch { return null; }
}
function passLineShow(text, { kind = 'running', warn: isWarn = false, retry = false, hideMs = 0 } = {}) {
    _passState = { kind, text, retry };
    if (_passHide) { clearTimeout(_passHide); _passHide = null; }
    const el = passLineEl();
    if (el) {
        try {
            if (el._txt) el._txt.textContent = text; else el.textContent = text;
            if (el._x) el._x.style.display = kind === 'running' ? '' : 'none';
            el.dataset.retry = retry ? '1' : '';
            el.classList.toggle('on', !!text);
            el.classList.toggle('warn', !!isWarn);
        } catch { /* cosmetic */ }
    }
    if (hideMs > 0) {
        _passHide = setTimeout(() => { _passHide = null; if (_passState.kind !== 'running') passLineShow('', { kind: 'idle' }); }, hideMs);
        if (typeof _passHide?.unref === 'function') _passHide.unref();
    }
}
function passLineTick() {
    const secs = Math.max(0, Math.round((Date.now() - _passSince) / 1000));
    const lastMs = Number(picPass.last()?.ok && picPass.last()?.ms) || 0;
    const usual = lastMs > 5000 ? ` (last time ${Math.round(lastMs / 1000)} s)` : '';
    passLineShow(_sendWaiting
        ? `Your message is sent. The reply starts as soon as the picture prompts of the last reply are written… ${secs} s${usual}`
        : `Writing the picture prompts and the VIR update for this reply… ${secs} s${usual}`, { kind: 'running' });
}
function passLineFlash() {
    try { const el = passLineEl(); if (!el) return; el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash'); } catch { /* cosmetic */ }
}
function picPassStatus(kind, info = {}) {
    try { document.body?.classList?.toggle?.('ff4-pic-pass-busy', kind === 'running'); } catch { /* no DOM */ }
    if (_passTimer) { clearInterval(_passTimer); _passTimer = null; }
    if (kind === 'running') {
        _passSince = Date.now();
        passLineTick();
        _passTimer = setInterval(passLineTick, 1000);
        if (typeof _passTimer?.unref === 'function') _passTimer.unref();
    } else if (kind === 'done') {
        const n = info.placed || 0;
        if (info.left > 0) passLineShow(n ? `${n} picture prompt${n === 1 ? '' : 's'} written, ${info.left} still missing. Click here to write the rest.` : `${info.packets ? 'The VIR update is written, but the' : 'The'} ${info.left} picture prompt${info.left === 1 ? ' is' : 's are'} still missing. Click here to write ${info.left === 1 ? 'it' : 'them'}.`, { kind: 'unfinished', warn: true, retry: true });
        else if (!info.packets) passLineShow(`${info.packetOnly ? 'Request 2 wrote no VIR update' : `Picture prompts placed (${n}), but request 2 wrote no VIR update`}; the rows are unchanged. Click here to try the update again.`, { kind: 'unfinished', warn: true, retry: true });
        else passLineShow(info.packetOnly ? 'VIR updated.' : `Picture prompts placed (${n}), VIR updated.`, { kind: 'done', hideMs: 5000 });
    } else if (kind === 'failed') {
        // A run that failed with an answer (error, time limit, cut off) is not run again by itself; only an interrupted one is.
        try { const p = getContext().chat?.[info.index]?.extra?.[EXT]?.picPass; if (p?.pending && p.token === info.token) p.failed = String(info.reason || 'failed').slice(0, 200); } catch { /* cosmetic */ }
        passLineShow(`${info.reason || 'Request 2 failed'}. The reply is unchanged. Click here to try again.`, { kind: 'failed', warn: true, retry: true });
    } else if (kind === 'skipped') {
        passLineShow('This reply has no scene header and no picture marker, so no pictures or VIR update were written for it. Click here to write them anyway.', { kind: 'skipped', warn: true, retry: true, hideMs: 20000 });
    } else {
        passLineShow('', { kind: 'idle' });
        if (kind === 'cancelled') reconcileSoon('request 2 cancelled', 1500);
    }
    try { updateStatus(); } catch { /* panel not built yet */ }
}
/** A story reply opens with its scene header ("**date | time | place | weather**"). A reply without one and without a
 *  marker is not a scene (a model answering the rules, an out-of-character note). */
function replyHasSceneHeader(text) {
    const first = String(text || '').replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '').split('\n').map(l => l.trim()).find(Boolean) || '';
    return (first.match(/\|/g) || []).length >= 2;
}
/** Is a press of Send refused right now? While a message already waits for request 2, and for an empty message while
 *  request 2 runs (an empty send makes the model answer its rules instead of the story). */
function picPassSendBlocked(empty) { return _sendWaiting || (!!empty && picPassPending()); }

// ── Reconcile: what does the last reply still need? ──
const PIC_PASS_RESUME_MS = 20 * 60 * 1000;
const _passResumed = new Set();
/** The newest reply, when only the player's own messages come after it (a message that was sent and not answered yet). */
function picPassLastReply(chat) {
    for (let i = (chat || []).length - 1; i >= 0; i--) {
        const m = chat[i];
        if (!m) return -1;
        if (m.is_user && !m.is_system) continue;
        return m.is_system ? -1 : i;
    }
    return -1;
}
/** The last reply, when it is not complete: request 2 never applied, markers left open, or no VIR update. */
function picPassUnfinished() {
    if (!twoPassActive() || picPassPending()) return null;
    const chat = getContext().chat || [];
    const i = picPassLastReply(chat);
    const msg = chat[i];
    if (i <= 0 || !msg) return null;
    const pp = msg.extra?.[EXT]?.picPass;
    const markers = countMarkers(msg.mes);
    const key = `${picPassChatId()}:${msg.send_date || i}:${Number(msg.swipe_id) || 0}`;
    if (pp?.pending) return { index: i, kind: 'pending', failed: !!pp.failed, at: Number(pp.at) || Number(String(pp.token || '').split('-')[0]) || 0, key, markers };
    if (markers) return { index: i, kind: pp?.done ? 'partial' : 'markers', at: 0, key, markers };
    if (pp?.done && !pp.packets) return { index: i, kind: 'nopacket', at: 0, key, markers: 0 };
    if (pp?.stopped) return { index: i, kind: 'stopped', at: 0, key, markers: 0 };
    if (pp?.continued) return { index: i, kind: 'continued', at: 0, key, markers: 0 };
    return null;
}
// Continue: SillyTavern rebuilds the reply from its PROMPT copy plus the new text. In that copy the story preset's
// cleanup has turned every drawn picture and every picture tag into a bare <pic> marker, so the reply came back with its
// finished pictures as empty markers (test matrix 2026-11-27: both were written and drawn a second time).
// The reply's own pictures are put back at their places; only markers of the added text stay open.
const PIC_ITEM_RE = /!\[[^\]\n]*\]\([^)\n]*\)|<pic\b(?:[^<>"']|"[^"]*"|'[^']*')*>(?:[ \t]*<\/pic>)?/gi;
let _continueOrig = null;
function picPassRestoreContinued(msg) {
    const o = _continueOrig;
    _continueOrig = null;
    if (!o || o.msg !== msg || o.mes === msg.mes) return 0;
    const items = String(o.mes || '').match(PIC_ITEM_RE) || [];
    if (!items.length) return 0;
    const now = String(msg.mes || '').match(PIC_ITEM_RE) || [];
    const bare = t => countMarkers(t) === 1;
    if (now.length < items.length || now.slice(0, items.length).some(t => !bare(t))) return 0;   // not the shape the cleanup leaves
    let k = 0, restored = 0;
    msg.mes = msg.mes.replace(PIC_ITEM_RE, (m) => { const it = items[k++]; if (it === undefined) return m; if (it !== m) restored++; return it; });
    return restored;
}
/** A reply request 2 was not started for, although it is a story reply: Stop was pressed, or text was added with
 *  Continue and brought no new marker. The reconcile step then offers the missing part. */
function picPassNoteSkipped(i, msg, genType) {
    if (!twoPassActive() || i <= 0 || !msg) return;
    const t = String(genType || '');
    const pp = msg.extra?.[EXT]?.picPass;
    if (_genStopped && ['normal', 'swipe', 'regenerate'].includes(t) && !pp?.done && !pp?.pending) {
        msg.extra = msg.extra || {}; msg.extra[EXT] = msg.extra[EXT] || {};
        msg.extra[EXT].picPass = { stopped: true, at: Date.now() };
    } else if (t === 'continue' && !_genStopped && pp?.done) pp.continued = true;
}
/** The player's own cancel (status line "✕ cancel", /pic-pass cancel). Request 2 is stopped and nothing of it is
 *  applied; a message that waits is let through with the rows as they are. The reply is marked so that it is NOT run
 *  again by itself: the status line offers it. */
function picPassUserCancel() {
    const j = picPass.current();
    if (!j && !_passPlanned) return false;
    if (!j) { _planDropped = true; reconcileSoon('request 2 cancelled', 1500); return true; }
    try {
        const pp = j.msg?.extra?.[EXT]?.picPass;
        if (pp?.pending && pp.token === j.token) pp.failed = 'cancelled by you';
    } catch { /* the mark is best effort */ }
    picPass.cancel('cancelled by you');
    // Saved soon, so a reload does not take the reply for an interrupted one and run it again.
    const chatId = j.chatId;
    const t = setTimeout(() => { try { if (picPassChatId() === chatId && !stGenerating()) Promise.resolve(getContext().saveChat?.()).catch(() => {}); } catch { /* saved with the next change */ } }, 400);
    if (typeof t?.unref === 'function') t.unref();
    return true;
}
/** Runs after every event that can change the last reply. Does exactly one thing: nothing (complete or busy), request 2
 *  again (once, when it was started recently and never applied), or a clickable notice in the status line. */
function picPassReconcile(reason = '') {
    if (stGenerating()) return null;
    const u = picPassUnfinished();
    if (!u) { if (_passState.kind === 'unfinished') passLineShow('', { kind: 'idle' }); return null; }
    const auto = settings().twoPass?.autoResume !== false;
    if (auto && u.kind === 'pending' && !u.failed && u.at && Date.now() - u.at < PIC_PASS_RESUME_MS && !_passResumed.has(u.key)) {
        _passResumed.add(u.key);
        log(`request 2 for reply ${u.index} never finished (${reason || 'check'}); running it again`);
        return picPassRetry();
    }
    if (_passState.kind === 'failed' && _passState.retry) return null;   // the failure line already offers the retry
    const text = u.kind === 'nopacket' ? 'The last reply has its pictures but no VIR update. Click here to write the update.'
        : u.kind === 'stopped' ? 'The last reply was stopped, so it has no pictures and no VIR update. Click here to write them for the text that is there.'
        : u.kind === 'continued' ? 'Text was added to the last reply. Click here to update VIR for the added text.'
        : u.kind === 'partial' ? `${u.markers} picture${u.markers === 1 ? '' : 's'} of the last reply ${u.markers === 1 ? 'is' : 'are'} not written yet. Click here to write ${u.markers === 1 ? 'it' : 'them'}.`
            : 'The last reply has no pictures and no VIR update yet. Click here to write them.';
    passLineShow(text, { kind: 'unfinished', warn: true, retry: true });
    return null;
}
let _reconcileTimer = null;
function reconcileSoon(reason, ms = 600) {
    if (_reconcileTimer) clearTimeout(_reconcileTimer);
    _reconcileTimer = setTimeout(() => { _reconcileTimer = null; try { picPassReconcile(reason); } catch (e) { warn('request 2 reconcile:', e?.message || e); } }, ms);
    if (typeof _reconcileTimer?.unref === 'function') _reconcileTimer.unref();
}

const picPass = createPicPass({
    getContext, settings, warn, log,
    pair: twoPassPair,
    rules: picPassRules,
    card: picPassCard,
    state: picPassState,
    // A branch or copied chat gets its own lorebook before anything is read or written for it.
    prepare: async () => { if (historyOn()) { try { await withVirLock(() => historyAdoptChat()); } catch (e) { warn('request 2: branch lorebook:', e?.message || e); } } },
    // The answer is not placed while the reply's edit box is open (saving the box would lose the tags).
    ready: async (j) => {
        if (!picPassEditOpen(j.index)) return;
        passLineShow('The picture prompts are written. They are placed as soon as you close the edit box of that reply.', { kind: 'running' });
        while (picPassEditOpen(j.index) && !j.abort.signal.aborted) await passSleep(500);
    },
    // Markers added by code: the swipe copy and the screen follow, and the chat is saved.
    touched: (j) => {
        try { syncMesToSwipe(j.index); } catch { /* not last */ }
        try { if (!picPassEditOpen(j.index)) getContext().updateMessageBlock?.(j.index, j.msg); } catch { /* cosmetic */ }
    },
    mark: (j) => {
        j.msg.extra = j.msg.extra || {}; j.msg.extra[EXT] = j.msg.extra[EXT] || {};
        const old = j.msg.extra[EXT].picPass;
        j.msg.extra[EXT].picPass = { token: j.token, pending: true, at: Date.now(), ...(old?.done ? { was: { placed: old.placed, packets: old.packets } } : {}) };
        // Saved within a second: a reload while request 2 runs must find the mark.
        const chatId = j.chatId;
        const t = setTimeout(() => { try { if (picPassChatId() === chatId && !stGenerating()) Promise.resolve(getContext().saveChat?.()).catch(() => {}); } catch { /* saved with the next change */ } }, 1000);
        if (typeof t?.unref === 'function') t.unref();
    },
    apply: async (j, parsed, answer) => {
        const r = await withVirLock(() => applyPicPassLocked(j, parsed, answer));
        // Outside the lock: the image extension draws the placed tags when it hears this.
        if (r?.ok && r.placed) Promise.resolve(eventSource.emit('ff4-vir:pics-placed', { messageId: j.index, placed: r.placed })).catch(e => warn('pics-placed event:', e?.message || e));
        return r;
    },
    lastMainEnd: () => _mainGenEndedAt,
    chatId: picPassChatId,
    status: picPassStatus,
});
/** Is this reply one that request 2 should finish? (story-only reply of a visible generation in two-request mode) */
function picPassWanted(i, msg, eligible, genType, startLen = 0) {
    if (!eligible || i <= 0 || _genStopped || !twoPassActive()) return false;
    const t = String(genType || '');
    if (!['normal', 'swipe', 'regenerate', 'continue'].includes(t)) return false;
    // A generation that left no new reply (failed, stopped before the first word, cancelled in the hold): nothing to finish.
    if (i < (t === 'normal' ? startLen : startLen - 1)) return false;
    if (/```vir|<vir_sync|"schema"\s*:\s*3/.test(msg.mes || '')) return false;   // a reply that brought its own packet takes the old path
    const markers = countMarkers(msg.mes);
    if (t === 'continue') return markers > 0;   // new markers in the continued text; without them the reconcile step offers the VIR update
    const ext = msg.extra?.[EXT];
    if (ext?.picPass?.done || (Array.isArray(ext?.packets) && ext.packets.length)) return false;
    if (!markers && !replyHasSceneHeader(msg.mes)) { picPassStatus('skipped'); return false; }
    return true;
}
/** Runs request 2 again for the last reply (status line, button, /pic-pass). */
async function picPassRetry({ packetOnly = false } = {}) {
    if (!twoPassActive()) return { ok: false, reason: replyMode() === 'two' ? 'two-request mode has no preset pair for the selected preset' : 'Reply mode is "One request"' };
    if (stGenerating()) return { ok: false, reason: 'A reply is being written. Try again when it has finished' };
    if (picPassPending()) return { ok: false, reason: 'Request 2 is already running' };
    const chat = getContext().chat || [];
    const i = picPassLastReply(chat);
    const msg = chat[i];
    if (i < 0 || !msg) return { ok: false, reason: 'The last message is not a reply' };
    const hasPics = hasFullPicTag(msg.mes) || /!\[generated image\]/i.test(msg.mes || '') || Object.keys(msg.extra?.inlineImagePrompts || {}).length > 0;
    const pp = msg.extra?.[EXT]?.picPass;
    if (!countMarkers(msg.mes) && !packetOnly) {
        if (pp?.continued) packetOnly = true;   // text added with Continue, no new marker: only the VIR update
        else if (hasPics) {
            if (pp?.done && pp.packets) return { ok: false, reason: 'The last reply already has its pictures and its VIR update' };
            packetOnly = true;   // every picture is there: only the VIR update is written again
        }
    }
    return picPass.start(i, { packetOnly });
}
/** SillyTavern's generation interceptor (manifest: generate_interceptor). It runs after the player's message is shown
 *  and the Stop button is up, and before the lorebook is read: the right place to wait for request 2. */
async function ff4VirGenerateInterceptor(chat, contextSize, abort, type) {
    try {
        if (!twoPassActive() || !picPassPending()) return;
        if (['quiet', 'impersonate', 'swipe', 'regenerate'].includes(String(type || ''))) return;
        const chatId = picPassChatId();
        _holdStop = false;
        _sendWaiting = true;
        try { passLineTick(); } catch { /* cosmetic */ }
        const deadline = Date.now() + picPass.timeoutMs() + 15000;
        while (picPassPending() && !_holdStop && picPassChatId() === chatId && Date.now() < deadline) await passSleep(150);
        // Stop pressed, or the chat was switched: this generation ends here. Request 2 itself goes on.
        if (_holdStop || picPassChatId() !== chatId) {
            // This generation wrote nothing: the reply-end handler must not take it for a real turn.
            _missEligibleGeneration = false; _genType = '';
            if (typeof abort === 'function') abort(true);
            return;
        }
    } catch (e) {
        warn('request 2 hold:', e?.message || e);
    } finally {
        _sendWaiting = false;
        _holdStop = false;
    }
}
try { globalThis.ff4VirGenerateInterceptor = ff4VirGenerateInterceptor; } catch { /* no global */ }
/** An empty Send while request 2 runs is refused (it would make the model answer its rules). */
function installSendGuard() {
    try {
        if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
        const block = (ev) => {
            if (!_sendWaiting && !picPassPending()) return;
            const isSend = ev.type === 'click' ? !!ev.target?.closest?.('#send_but') : (ev.key === 'Enter' && !ev.shiftKey && ev.target?.id === 'send_textarea');
            if (!isSend) return;
            const typed = String(document.getElementById('send_textarea')?.value || '').trim();
            if (typed.startsWith('/')) return;   // slash commands are not held
            if (!picPassSendBlocked(!typed)) return;
            ev.preventDefault(); ev.stopImmediatePropagation();
            passLineFlash();
        };
        document.addEventListener('click', block, true);
        document.addEventListener('keydown', block, true);
    } catch { /* no DOM */ }
}

// ── Placeholders at the picture positions (display only; the stored reply text is never touched) ──
const PIC_SLOT_FULL_RE = /<pic\b(?:[^<>"']|"[^"]*"|'[^']*')*\bprompt\s*=(?:[^<>"']|"[^"]*"|'[^']*')*>/gi;
function picsOffForChat() { try { return !!globalThis.stImageAutoGen?.isChatDisabled?.(); } catch { return false; } }
function installPicSlots() {
    try {
        // The context hands out the formatter itself (older builds: the class with .instance).
        const mfRaw = getContext().messageFormatter;
        const mf = (mfRaw && typeof mfRaw.addHook === 'function') ? mfRaw : mfRaw?.instance;
        if (mf && typeof mf.addHook === 'function') {
            mf.addHook((mes, c) => {
                if (typeof mes !== 'string' || c?.isUser || c?.isSystem || c?.isReasoning || mes.indexOf('<pic') < 0) return mes;
                let out = mes.replace(PIC_MARKER_RE, () => '\n\n<small class="ff4-pic-slot ff4-pic-slot-open">&#128444;</small>\n\n');
                if (replyMode() === 'two' && globalThis.stImageAutoGen?.state) {
                    let st = '';
                    try { st = picsOffForChat() ? 'off' : String(globalThis.stImageAutoGen.state(c.messageId) || 'idle'); } catch { st = 'idle'; }
                    if (st !== 'done') out = out.replace(PIC_SLOT_FULL_RE, () => `\n\n<small class="ff4-pic-slot ff4-pic-slot-${st}">&#128444;</small>\n\n`);
                }
                return out;
            }, { stage: 'beforeRegex' });
        }
        if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
        document.addEventListener('click', async (ev) => {
            const slot = ev.target?.closest?.('.custom-ff4-pic-slot');
            if (!slot) return;
            const mes = slot.closest('.mes');
            const id = Number(mes?.getAttribute('mesid'));
            if (!Number.isInteger(id)) return;
            const img = globalThis.stImageAutoGen;
            if (slot.classList.contains('custom-ff4-pic-slot-open')) {
                if (id !== picPassLastReply(getContext().chat || [])) { if (typeof toastr !== 'undefined') toastr.info('Pictures can be written for the last reply only.', 'FF4 VIR'); return; }
                const r = await picPassRetry();
                if (!r?.ok && r?.reason && !r.ms && typeof toastr !== 'undefined') toastr.warning(r.reason, 'FF4 VIR');
                return;
            }
            if (!img?.drawMessage || slot.classList.contains('custom-ff4-pic-slot-drawing')) return;
            if (slot.classList.contains('custom-ff4-pic-slot-off')) {
                try { img.setChatDisabled?.(false); } catch { /* older image extension */ }
            }
            img.drawMessage(id, { force: true });
        }, false);
    } catch (e) { warn('picture placeholders:', e?.message || e); }
}

let _genType = '';
let _lastSeenPreset = '';
function onGenerationStartedForMisses(type, options = {}, dryRun = false) {
    // 6.9.0: the profile also follows the preset name seen at generation start; the PRESET_CHANGED event is not
    // always delivered (seen after a /preset slash command, 2026-11-05).
    try {
        const name = String(getContext()?.chatCompletionSettings?.preset_settings_openai || '');
        if (name && name !== _lastSeenPreset) { _lastSeenPreset = name; followPreset(name).catch(e => warn('followPreset failed:', e?.message)); }
    } catch { /* ignore */ }
    _missEligibleGeneration = !dryRun && !['quiet', 'impersonate'].includes(type)
        && !options?.quiet_prompt && !options?.quietImage;
    _genType = _missEligibleGeneration ? String(type || 'normal') : '';
    // 6.12.0: ST awaits this event before it deletes a regenerated reply and before it builds the prompt, so the old
    // reply's changes are taken back here and the new reply is written from the state before it.
    // 6.14.0: request 2 of the previous reply. A swipe or regenerate replaces the reply it was written for, so it is
    // dropped here. Every other visible generation waits for it in the generation interceptor
    // (ff4VirGenerateInterceptor): there the player's message is already shown and the Stop button works.
    const visible = !dryRun && type !== 'quiet' && !options?.quiet_prompt && !options?.quietImage;
    if (visible) {
        _genStopped = false;
        if (_missEligibleGeneration) _genStartLen = (getContext().chat || []).length;
        _continueOrig = null;
        if (String(type) === 'continue' && twoPassActive()) { const c = getContext().chat || []; const m = c[c.length - 1]; if (m && !m.is_user && !m.is_system) _continueOrig = { msg: m, mes: String(m.mes || '') }; }
        if (['swipe', 'regenerate'].includes(String(type))) {
            if (_passPlanned) _planDropped = true;
            picPass.cancel(String(type));
        }
    }
    if (!_missEligibleGeneration || !historyOn()) return undefined;
    const genType = _genType;
    return withVirLock(() => historyOnGenerationStart(genType)).catch(e => warn('VIR backup (generation start):', e?.message || e));
}

function handleGenerationEnded() {
    // 6.9.0: read the real-turn flag before the first await. With streaming on, another extension's quiet generation
    // (memory, summaries) can start while the packet is being parsed and reset the flag, so the reply counted as
    // quiet: no drift measurement, no miss tracking, no recall decay.
    const eligibleAtStart = _missEligibleGeneration;
    const genType = _genType;
    const startLen = _genStartLen;
    _missEligibleGeneration = false;
    _genType = '';
    // 6.14.0: "request 2 is planned" from this moment, so a message sent in the gap before it starts waits for it too.
    const planned = eligibleAtStart && !_sendWaiting && twoPassActive() && !picPass.busy();
    if (planned) { _passPlanned = true; _planDropped = false; }
    return withVirLock(() => handleGenerationEndedLocked(eligibleAtStart, genType, startLen)).then((r) => {
        if (eligibleAtStart) _mainGenEndedAt = Date.now();
        // 6.13.0: request 2 starts only after the lock is released (a request inside it would freeze swipes and deletes).
        if (r?.picPass && !_planDropped) picPass.start(r.picPass.index);
        return r;
    }).finally(() => {
        if (planned) _passPlanned = false;
        if (eligibleAtStart) reconcileSoon('reply ended', 700);
    });
}
async function handleGenerationEndedLocked(eligibleAtStart, genType, startLen = 0) {
    if (isVirDisabledForChat()) { emitVirParsed({ messageId: -1, disabled: true }); return; }
    // Stop announces the end of the generation before it announces the stop: one task later both are known.
    if (eligibleAtStart && twoPassActive()) await new Promise(r => setTimeout(r, 0));
    const context = getContext();
    if (!context.chat?.length) return;
    for (let i = context.chat.length - 1; i >= 0; i--) {
        const msg = context.chat[i];
        if (!msg || msg.is_user || msg.is_system) continue;
        // 6.14.0 two-request mode: a generation that left no reply of its own (failed, stopped while it waited for
        // request 2) must not touch the reply before it, whose request 2 may still be running.
        const fresh = i >= (genType === 'normal' ? startLen : startLen - 1);
        if (eligibleAtStart && !fresh && twoPassActive()) return;

        // 6.12.0: back up the state this reply is about to change (visible generations only).
        let hist = null;
        if (eligibleAtStart && historyOn()) { try { hist = await historyBeforeApply(i, msg, genType); } catch (e) { warn('VIR backup (before):', e?.message || e); } }

        // 6.13.0 two-request mode: this reply is story only. The backup is taken, the turn counts for recall, and
        // request 2 brings the packet and the pictures. No miss, no drift measurement (it would clear the feedback
        // request 2 still needs) and no ff4-vir:parsed yet.
        if (eligibleAtStart && genType === 'continue' && twoPassActive()) {
            let back = 0;
            try { back = picPassRestoreContinued(msg); } catch (e) { warn('Continue: pictures not restored:', e?.message || e); }
            if (back) {
                try { syncMesToSwipe(i); } catch { /* not last */ }
                try { if (!picPassEditOpen(i)) context.updateMessageBlock?.(i, msg); } catch { /* cosmetic */ }
                log(`Continue: ${back} picture(s) of the reply put back at their places`);
            }
        }
        if (picPassWanted(i, msg, eligibleAtStart, genType, startLen)) {
            try { await decayRecall(); } catch (e) { error('recall decay:', e); }
            if (hist) { try { await historyAfterApply(hist, i, msg, 0); } catch (e) { warn('VIR backup (after):', e?.message || e); } }
            return { picPass: { index: i } };
        }
        if (eligibleAtStart) picPassNoteSkipped(i, msg, genType);

        // Parse VIR data
        let processedRaw = [];
        try { processedRaw = await processMessageData(i) || []; } catch (e) { error('handleGenerationEnded parse:', e); }

        // ── Miss tracking: count consecutive turns with NO parsed vir block.
        //    When AI starts skipping the fence (common after many turns),
        //    escalate the depth-1 priority reminder. Reset on successful parse.
        let eligibleTurn = false;
        try {
            const st = settings();
            const missesBefore = st.consecutiveMisses || 0;
            const sigPresent = !!(msg.extra && msg.extra[EXT] && Array.isArray(msg.extra[EXT].processed) && msg.extra[EXT].processed.length);
            const messageHadAnyVirContent = /```vir|<vir_sync|"schema"\s*:\s*3/.test(msg.mes || '');
            const eligible = eligibleAtStart && i > 0;
            eligibleTurn = eligible;
            if (processedRaw.length > 0 || sigPresent || messageHadAnyVirContent) {
                if ((st.consecutiveMisses || 0) > 0) {
                    log(`VIR parsed — resetting miss counter (was ${st.consecutiveMisses})`);
                }
                st.consecutiveMisses = 0;
            } else if (eligible && !twoPassActive()) {
                // Only a real chat reply can miss: quiet/background generations
                // (memory summaries, image prompts) and the greeting used to
                // pin the counter at its cap while every reply carried VIR.
                // True miss — AI sent a substantive reply with no vir content at all
                const wordCount = (msg.mes || '').trim().split(/\s+/).length;
                if (wordCount > 40) {
                    // Cap the streak so the escalation stabilises instead of
                    // running away to "your last 905 replies skipped…". Past the
                    // cap the model clearly isn't emitting the fence (often it's
                    // landing in stripped reasoning); screaming a bigger number
                    // only bloats the prompt and makes things worse.
                    const MISS_CAP = 5;
                    st.consecutiveMisses = Math.min(MISS_CAP, (st.consecutiveMisses || 0) + 1);
                    st.totalMisses = (st.totalMisses || 0) + 1;
                    warn(`VIR miss #${st.consecutiveMisses} (cap ${MISS_CAP}, total ${st.totalMisses}) — escalating depth-1 reminder`);
                }
            }
            if ((st.consecutiveMisses || 0) !== missesBefore) {
                saveSettingsDebounced();
                // The packet sync already ran with the old counter; write the
                // recovery entry's new state now so the NEXT turn sees it.
                await syncRecoveryEntry();
            }
            // Re-inject contract + escalated priority for the NEXT turn
            await injectVirContract();
        } catch (e) { warn('miss tracking failed:', e); }

        // Fetch fresh mes! Another extension (like st-image-auto-generation) might
        // have modified msg.mes during the await above. Using a stale string here
        // would overwrite and erase their changes.
        const currentMes = msg.mes || '';

        // Strip VIR blocks from msg.mes
        if (settings().autoHideSyncedPackets) {
            const cleaned = stripVirFromMessage(currentMes, processedRaw);
            if (cleaned !== currentMes) {
                msg.mes = cleaned;
                try { context.saveChat(); } catch (e) { warn('saveChat failed:', e); }
                // Also strip from DOM if already rendered
                const domEl = document.querySelector(`.mes[mesid="${i}"] .mes_text`);
                if (domEl) stripVirFromDom(domEl);
            }
        }

        // Decay recall counters: only a real chat turn is a turn. Quiet
        // generations (summaries, image prompts) used to burn recall faster
        // than the story moved.
        if (eligibleTurn) {
            try { await decayRecall(); } catch (e) { error('recall decay:', e); }
        }
        // 6.9.0: measure how well this reply's pictures pasted the stored rows (feedback for the next turn), refresh
        // the depth-1 pic block, then tell the image extension that the rows are current (it waits for this in
        // vir-first mode before drawing).
        let drift = null;
        const freshOutfit = [...(processedRaw.outfitSent || [])];
        if (eligibleTurn) { try { freshOutfit.push(...await fillOutfitFromPics(msg, { created: processedRaw.createdNoOutfit || [], fresh: freshOutfit, messageId: i })); } catch (e) { warn('outfit from pic:', e); } }
        if (eligibleTurn) { try { drift = await notePicDriftForMessage(msg, i, { fresh: freshOutfit }); } catch (e) { warn('pic drift:', e); } }
        if (hist) { try { await historyAfterApply(hist, i, msg, processedRaw.applied || 0); } catch (e) { warn('VIR backup (after):', e?.message || e); } }
        emitVirParsed({ messageId: i, swipeId: Number(msg.swipe_id) || 0, packets: processedRaw.length, eligible: eligibleTurn, drift });
        break;
    }
}

/**
 * MESSAGE_RECEIVED handler — DOM-only strip (matches RPG HUD).
 * Never touches msg.mes — that's handled by GENERATION_ENDED.
 */
function handleMessageReceived(mesId) {
    if (isVirDisabledForChat()) return;
    const context = getContext();
    const idx = typeof mesId === 'number' ? mesId : context.chat.length - 1;
    const msg = context.chat?.[idx];
    if (!msg || msg.is_user) return;
    const el = document.querySelector(`.mes[mesid="${idx}"] .mes_text`);
    if (el) stripVirFromDom(el);
}

/**
 * CHARACTER_MESSAGE_RENDERED handler — DOM-only strip after render.
 * Catches any VIR fences that survived into rendered HTML.
 */
function handleMessageRendered(mesId) {
    if (isVirDisabledForChat()) return;
    const context = getContext();
    const idx = typeof mesId === 'number' ? mesId : context.chat.length - 1;
    const el = document.querySelector(`.mes[mesid="${idx}"] .mes_text`);
    if (el) stripVirFromDom(el);
}

// ============================================================================
// RECALL DECAY
// ============================================================================
async function decayRecall() {
    const worldName = currentWorldName();
    if (!worldName) return;
    const recall = recallOf(worldName);
    if (!Object.keys(recall).length) return;
    let expired = false;
    let tickedDown = false;
    for (const name of Object.keys(recall)) {
        recall[name]--;
        tickedDown = true;
        if (recall[name] <= 0) { delete recall[name]; expired = true; }
    }
    // P0-2 FIX: always persist when ANY recall counter ticked down, not only
    // when an entry expired. Previously decremented values stayed in memory
    // until the entry hit zero, so a page reload could reset the counter back
    // to its pre-decay value, and the constant-injected character pool grew
    // unboundedly over long sessions.
    if (tickedDown) saveVirData(worldName);
    if (expired) {
        const data = await loadWorldInfo(worldName);
        if (data) {
            // A recall expiring must not demote the characters still on scene.
            const activeNames = new Set(characterEntries(data)
                .filter(([, entry]) => entry?.order === TIER.ACTIVE.order && entry?.depth === TIER.ACTIVE.depth)
                .map(([, entry]) => characterEntryName(entry))
                .filter(Boolean));
            const pinned = getPinnedSet(worldName);
            const recallSet = new Set(Object.keys(recall));
            setActiveFlags(data, activeNames, pinned, recallSet);
            ensureFF4StateEntry(data);
            await saveWorldInfo(worldName, data, true);
        }
    }
}

// ============================================================================
// SLASH COMMANDS (minimal — 5 essentials)
// ============================================================================
// ============================================================================
// v5.5 — VIR utility commands (show / export / import / archive / restore)
// ============================================================================
const ARCHIVES_WORLD = 'FF4 VIR - Archives';

async function loadArchivesWorld() {
    let data = await loadWorldInfo(ARCHIVES_WORLD).catch(() => null);
    if (!data) {
        data = { entries: {} };
        await saveWorldInfo(ARCHIVES_WORLD, data);
        // Make sure ST sees the new world in its registry
        try { await updateWorldInfoList?.(); } catch { /* ignore */ }
    }
    return data;
}

function printToChat(message) {
    // Fall through to console if we can't post to chat — never throw.
    try {
        const ctx = getContext();
        ctx?.sendSystemMessage
            ? ctx.sendSystemMessage('generic', String(message || ''))
            : console.log(`[${EXT}]`, message);
    } catch (err) {
        console.log(`[${EXT}]`, message, err?.message);
    }
}

async function virshowCmd(args, value) {
    const name = String(value || '').trim();
    if (!name) return 'Usage: /virshow <Name>';
    const worldName = currentWorldName();
    if (!worldName) return 'No active chat.';
    const data = await loadWorldInfo(worldName);
    const entry = data ? findCharacterEntry(data, name) : null;
    if (!entry) return `No VIR entry found for "${name}". Try /vir-list to see active names.`;
    const vir = entryVir(entry);
    const lines = [`**VIR entry — ${characterEntryName(entry)}**`];
    const printable = (k, v) => v ? lines.push(`- ${k}: ${Array.isArray(v) ? v.join('; ') : v}`) : null;
    printable('full_name', vir.full_name);
    printable('source', vir.source);
    printable('species', vir.species);
    printable('gender', vir.gender);
    printable('ethnicity', vir.ethnicity);
    printable('age_appearance', vir.age_appearance);
    printable('age_visible', vir.age_visible);
    printable('size_class', vir.size_class);
    printable('height', vir.height);
    printable('height_visual', vir.height_visual);
    printable('proportions', vir.proportions);
    printable('build', vir.build);
    printable('body', vir.body);
    printable('body_material', vir.body_material);
    printable('hair', vir.hair);
    printable('hair_state', vir.hair_state);
    printable('eyes', vir.eyes);
    printable('skin/fur/scales', vir.skin_fur_scales);
    printable('face_features', vir.face_features);
    printable('facial_hair', vir.facial_hair);
    printable('body_hair', vir.body_hair);
    printable('makeup_nails', vir.makeup_nails);
    printable('marks', vir.marks);
    printable('non_human', vir.non_human);
    printable('outfit', vir.outfit);
    printable('underwear', vir.underwear);
    printable('accessories', vir.accessories);
    printable('equipment', vir.equipment);
    printable('holding', vir.holding);
    printable('exposure', vir.exposure);
    printable('removed', vir.removed);
    printable('pose', vir.pose);
    printable('expression', vir.expression);
    printable('condition', vir.condition);
    printable('location_context', vir.location_context);
    if (vir.voice_lock?.dialogue_color) lines.push(`- dialogue_color: ${vir.voice_lock.dialogue_color}`);
    printToChat(lines.join('\n'));
    return '';
}

async function virexportCmd() {
    const worldName = currentWorldName();
    if (!worldName) return 'No active chat.';
    const data = await loadWorldInfo(worldName);
    if (!data) return 'No lorebook for current chat.';
    const payload = { world: worldName, exportedAt: new Date().toISOString(), version: VERSION, entries: data.entries || {} };
    const json = JSON.stringify(payload, null, 2);
    try {
        await navigator.clipboard.writeText(json);
        const count = Object.keys(payload.entries).length;
        return `Copied ${count} entr${count === 1 ? 'y' : 'ies'} to clipboard (world: ${worldName}).`;
    } catch (err) {
        console.log(`[${EXT}] /virexport JSON:`, json);
        return `Clipboard unavailable; full JSON printed to browser console. Error: ${err?.message || err}`;
    }
}

async function virimportCmd(args, value) {
    let raw = String(value || '').trim();
    if (!raw) {
        try { raw = (await navigator.clipboard.readText()).trim(); } catch { /* ignore */ }
    }
    if (!raw) return 'Usage: /virimport <json>  (or copy JSON to clipboard then run /virimport)';
    let parsed;
    try { parsed = JSON.parse(raw); } catch (err) { return `JSON parse error: ${err.message}`; }
    if (!parsed || typeof parsed !== 'object') return 'Imported value must be an object.';
    const importedEntries = parsed.entries && typeof parsed.entries === 'object' ? parsed.entries : parsed;
    if (typeof importedEntries !== 'object') return 'No "entries" object found in imported JSON.';
    const worldName = currentWorldName();
    if (!worldName) return 'No active chat.';
    const data = await loadWorldInfo(worldName) || { entries: {} };
    const target = getEntries(data);
    let added = 0, updated = 0;
    for (const imported of Object.values(importedEntries)) {
        if (!imported || typeof imported !== 'object') continue;
        const importedName = String(imported.comment || '').replace(/^VIR:\s*/i, '').trim();
        if (!importedName) continue;
        const existing = findCharacterEntry(data, importedName);
        if (existing) {
            Object.assign(existing, imported, { uid: existing.uid });   // keep existing UID
            updated++;
        } else {
            const uid = nextUid(data);
            target[uid] = { ...imported, uid };
            added++;
        }
    }
    await saveWorldInfo(worldName, data);
    return `Imported into ${worldName}: ${added} new, ${updated} updated.`;
}

async function virarchiveCmd(args, value) {
    const name = String(value || '').trim();
    if (!name) return 'Usage: /virarchive <Name>';
    const worldName = currentWorldName();
    if (!worldName) return 'No active chat.';
    const data = await loadWorldInfo(worldName);
    const entry = data ? findCharacterEntry(data, name) : null;
    if (!entry) return `No VIR entry to archive for "${name}".`;
    const archive = await loadArchivesWorld();
    const archiveEntries = getEntries(archive);
    const canonical = characterEntryName(entry);
    const existing = findCharacterEntry(archive, canonical);
    if (existing) {
        Object.assign(existing, entry, { uid: existing.uid });
    } else {
        const uid = nextUid(archive);
        archiveEntries[uid] = { ...entry, uid };
    }
    await saveWorldInfo(ARCHIVES_WORLD, archive);
    return `Archived "${canonical}" → ${ARCHIVES_WORLD}.`;
}

async function vircolorsCmd(args, value) {
    const st = settings();
    const arg = String(value || '').trim().toLowerCase();
    if (arg === 'on') st.dialogueColorEnabled = true;
    else if (arg === 'off') st.dialogueColorEnabled = false;
    else st.dialogueColorEnabled = !st.dialogueColorEnabled;
    saveSettingsDebounced();
    if (st.dialogueColorEnabled) {
        applyDialogueColors();
        return 'Dialogue colours ENABLED. Each VIR character\'s .name_text is now coloured per voice_lock.dialogue_color.';
    }
    // Strip colours from currently-rendered messages
    try { document.querySelectorAll('#chat .mes .name_text').forEach(n => n.style.removeProperty('color')); } catch { /* ignore */ }
    return 'Dialogue colours DISABLED.';
}

async function virrestoreCmd(args, value) {
    const name = String(value || '').trim();
    if (!name) return 'Usage: /virrestore <Name>';
    const worldName = currentWorldName();
    if (!worldName) return 'No active chat.';
    const archive = await loadArchivesWorld();
    const source = findCharacterEntry(archive, name);
    if (!source) return `No archived character matching "${name}". Use /virarchive first.`;
    const data = await loadWorldInfo(worldName) || { entries: {} };
    const target = getEntries(data);
    const canonical = characterEntryName(source);
    const existing = findCharacterEntry(data, canonical);
    if (existing) {
        Object.assign(existing, source, { uid: existing.uid });
    } else {
        const uid = nextUid(data);
        target[uid] = { ...source, uid };
    }
    await saveWorldInfo(worldName, data);
    await reapplyTiers();
    return `Restored "${canonical}" from archive into ${worldName}.`;
}

// ============================================================================
// v5.5 — image-anchor anti-drift check
// ============================================================================
// When applyDelta merges new VIR data over an existing entry, compare stable
// identity fields. If a stable field changed without an explicit story event,
// log a warning. Diagnostic only — does NOT block the change.
// gender/ethnicity/age_visible/height_visual are identity, not state: once the
// story sets them they never move. facial_hair, body_hair and makeup_nails stay
// out — shaving and makeup are legitimate in-story changes.
const ANTI_DRIFT_STABLE_FIELDS = ['species', 'build', 'anatomy', 'gender', 'ethnicity', 'age_appearance', 'age_visible', 'size_class', 'height', 'height_visual', 'hair', 'eyes', 'skin_fur_scales', 'body_material', 'non_human'];

function checkVirDrift(name, oldVir, newDelta) {
    if (!settings().enabled) return;
    if (!oldVir || typeof oldVir !== 'object') return;
    const changed = [];
    for (const field of ANTI_DRIFT_STABLE_FIELDS) {
        const oldV = String(oldVir[field] || '').trim();
        const newV = String(newDelta?.[field] || '').trim();
        if (newV && oldV && oldV !== newV) changed.push(`${field}: "${oldV}" → "${newV}"`);
    }
    if (changed.length) {
        warn(`Image-anchor drift for "${name}":\n  ${changed.join('\n  ')}\n  Stable fields normally never change; ensure the story event justifies this.`);
    }
}

async function registerSlashCommands() {
    try {
        // The parser class: from the context first, then from its own file (slash-commands.js stopped exporting it).
        const sc = getContext() || {};
        let Parser = sc.SlashCommandParser, SlashCommand = sc.SlashCommand;
        if (typeof Parser?.addCommandObject !== 'function') {
            try { Parser = (await import('../../../slash-commands/SlashCommandParser.js')).SlashCommandParser; } catch { /* next lookup */ }
        }
        if (typeof Parser?.addCommandObject !== 'function') {
            try { Parser = (await import('../../../slash-commands.js')).SlashCommandParser; } catch { /* none */ }
        }
        if (typeof SlashCommand?.fromProps !== 'function') {
            try { SlashCommand = (await import('../../../slash-commands/SlashCommand.js')).SlashCommand; } catch { /* old registration below */ }
        }
        const parser = Parser?.commands ? Parser : null;
        if (!parser) { warn('slash commands not registered: SillyTavern\'s command parser was not found'); return; }
        const reg = (name, callback, helpText) => {
            try {
                if (parser.addCommandObject && SlashCommand?.fromProps) {
                    parser.addCommandObject(SlashCommand.fromProps({
                        name,
                        callback,
                        helpString: helpText,
                    }));
                    return;
                }
                if (parser.addCommand) {
                    parser.addCommand(name, callback, [], helpText);
                    return;
                }
            } catch {
                if (typeof window.registerSlashCommand === 'function') {
                    window.registerSlashCommand(name, callback, [], helpText, true, true);
                }
            }
        };
        const recall = async (args, value) => {
            const name = String(value || '').trim();
            if (!name) return 'Usage: /vir-recall <Name>';
            const worldName = currentWorldName();
            if (!worldName) return 'No active chat.';
            const canonical = canonicalizeName(name).canonical;
            const turns = parseInt(args?.turns) || settings().recallTurnsDefault || 8;
            await recallCharacter(worldName, canonical, turns);
            return `Recalled ${canonical} for ${turns} turns.`;
        };
        const pin = async (args, value) => {
            const name = String(value || '').trim();
            if (!name) return 'Usage: /vir-pin <Name>';
            const worldName = currentWorldName();
            if (!worldName) return 'No active chat.';
            const canonical = canonicalizeName(name).canonical;
            pinCharacter(worldName, canonical);
            await reapplyTiers();
            return `Pinned ${canonical} (Tier A, always active).`;
        };
        const park = async (args, value) => {
            const name = String(value || '').trim();
            if (!name) return 'Usage: /vir-park <Name>';
            const worldName = currentWorldName();
            if (!worldName) return 'No active chat.';
            const canonical = canonicalizeName(name).canonical;
            unpinCharacter(worldName, canonical);
            delete recallForWrite(worldName)[canonical];
            saveVirData(worldName);
            await reapplyTiers();
            return `Parked ${canonical} (offscreen, keyword-only).`;
        };
        const list = async () => {
            const worldName = currentWorldName();
            if (!worldName) return 'No active chat.';
            const data = await loadWorldInfo(worldName);
            if (!data) return 'No lorebook.';
            const chars = characterEntries(data);
            if (!chars.length) return 'No characters registered.';
            const st = settings();
            const pinned = getPinnedSet(worldName);
            const recall = recallOf(worldName);
            const lines = [`VIR Characters (${chars.length}):`];
            for (const [, entry] of chars) {
                const name = characterEntryName(entry);
                const tier = getCharacterTierInfo(entry, name, pinned, recall).tier;
                lines.push(`  [${tier}] ${name}`);
            }
            return lines.join('\n');
        };
        const status = async () => {
            const worldName = currentWorldName();
            const st = settings();
            const chatOverrides = getChatOverrides();
            const lines = [
                `FF4 VIR v${VERSION}`,
                `Enabled: ${st.enabled}`,
                `Disabled for this chat: ${chatOverrides.disabled}`,
                `Smart tiers: ${st.smartTiers !== false}`,
                `Contract injection (legacy): ${st.contractInjection === true}`,
                `Template: ${getEffectiveTemplate()}${chatOverrides.templateMode ? ` (chat override; global ${st.templateMode || 'Detailed'})` : ` (global ${st.templateMode || 'Detailed'})`}`,
                `Current world: ${worldName || 'none'}`,
                `Session packets: ${sessionPacketCount}`,
                `Last sync: ${st.lastSyncStatus}`,
            ];
            return lines.join('\n');
        };
        const parseTemplateScope = (rawArgs, rawValue) => {
            const args = rawArgs || {};
            const source = String(rawValue || '');
            const globalFlag = args.global === true || args.global === 'true' || /\s--global\b/i.test(source) || /^--global\b/i.test(source);
            const cleaned = source.replace(/\s--global\b/ig, '').replace(/^--global\b\s*/i, '').trim();
            return { globalFlag, target: cleaned };
        };
        const sheetDirective = (kind, rawName) => {
            const name = canonicalizeName(String(rawName || '').trim()).canonical;
            if (!name) return `Usage: /vir${kind} <Name>`;
            const mode = settings().sheetCommandMode || getEffectiveTemplate();
            const common = `OOC: Pause the RP for one response and run a VIR ${kind.toUpperCase()} for ${name}. End with exactly one \`\`\`vir block using schema 3 so FF4 VIR Sync can ingest it.`;
            if (kind === 'quick') {
                return `${common} Emit a compact visual-only update/create for ${name}: full_name, source, species, age_appearance, height, build, hair, eyes, skin_fur_scales, face_features, body, marks, outfit, accessories, pose, expression, condition, location_context. Keep values short and image-friendly.`;
            }
            if (kind === 'repair') {
                return `${common} Repair missing or weak visual fields for ${name}. Prioritize full_name, full source/show/game/VN name or "original character", outfit pieces, marks, accessories, current pose/expression/condition, and PIC_COPY consistency. Do not invent a source if unknown.`;
            }
            if (kind === 'detail') {
                return `${common} ENRICH every visual field for ${name} with micro-anchors so the same pic prompt renders the same way every time. For each piece of outfit/underwear/accessories: colour shade + material + item type + cut/sleeve/neckline + fit + length + closure + distinguishing detail. For hair: shade + length to a body landmark + texture + styling + parting + fringe + distinguishing detail. For eyes: shade + secondary tone + shape + size + lash + distinguishing detail. For marks: type + size + exact placement relative to an anatomical landmark + colour + healing state. For footwear: height + closure with eyelet count if laced + heel type + toe shape. Replace any field value that has fewer than 6 concrete anchors. Preserve story-established facts; do not change what colour/style something WAS, only add detail. Output a single update packet containing only the enriched fields.`;
            }
            return `${common} Mode: ${mode}. Create or update a full identity sheet for ${name}: stable identity, full source, body, face, marks, clothing layers, accessories, equipment, pose, expression, condition, and location context. Preserve existing stable fields unless story evidence changed them.`;
        };
        reg('vir-recall', recall, 'Recall a character for N turns. Usage: /vir-recall <Name>');
        reg('vir-pin',    pin,    'Pin a character to Tier A (always active). Usage: /vir-pin <Name>');
        reg('vir-park',   park,   'Unpin/clear recall. Usage: /vir-park <Name>');
        reg('vir-unlock', async (args, value) => {
            const name = String(value || '').trim();
            if (!name) return 'Usage: /vir-unlock <Name> (or * for everyone): the next VIR packet may change that character\'s locked identity fields.';
            settings().identityUnlock = name === '*' ? '*' : canonicalizeName(name).canonical;
            saveSettingsDebounced();
            return `Identity unlocked for ${name} until the next VIR packet.`;
        }, 'Let the next VIR packet change a character\'s locked identity (face, hair, body). Usage: /vir-unlock <Name>');
        reg('vir-list',   list,   'List all VIR characters with their tier.');
        reg('vir-status', status, 'Show FF4 VIR extension status.');
        reg('vir-template', async (args, value) => {
            const { globalFlag, target } = parseTemplateScope(args, value);
            if (!target) {
                const overrides = getChatOverrides();
                const scope = overrides.templateMode ? `chat override ${overrides.templateMode}` : 'no chat override';
                return `Current template: ${getEffectiveTemplate()} (${scope}; global ${settings().templateMode || 'Detailed'}). Usage: /vir-template <Compact|Standard|Detailed> [--global]`;
            }
            const valid = ['Compact', 'Standard', 'Detailed'];
            const match = valid.find(v => v.toLowerCase() === target.toLowerCase());
            if (!match) return `Invalid template "${target}". Choose: ${valid.join(' | ')}`;
            if (globalFlag || !getCurrentChatId()) {
                settings().templateMode = match;
                saveSettingsDebounced();
            } else {
                await setChatOverrides({ ...getChatOverrides(), templateMode: match });
            }
            const select = document.getElementById('ff4_vir_template_mode');
            if (select && globalFlag) select.value = match;
            const r = await rerenderCurrentWorldForTemplate(false);
            await activateCurrentWorld();
            renderCharacterList();
            const tail = `${r.count} card(s) re-rendered from stored fields${r.lossy ? `, ${r.lossy} need the AI refresh` : ''}.`;
            return globalFlag || !getCurrentChatId()
                ? `Global template switched to ${match} (<=${resolveTemplateMode(match).budgetTokens} tok/char). ${tail}`
                : `Template override for this chat set to ${match} (<=${resolveTemplateMode(match).budgetTokens} tok/char). ${tail}`;
        }, 'Switch VIR template for this chat, or use --global for the global default. Usage: /vir-template <Compact|Standard|Detailed> [--global]');
        reg('vir-disable', async () => {
            if (!getCurrentChatId()) return 'No active chat.';
            await setChatOverrides({ ...getChatOverrides(), disabled: true });
            await activateCurrentWorld();
            return 'FF4 VIR disabled for this chat.';
        }, 'Disable FF4 VIR for the current chat.');
        reg('vir-enable', async () => {
            if (!getCurrentChatId()) return 'No active chat.';
            await setChatOverrides({ ...getChatOverrides(), disabled: false });
            await activateCurrentWorld();
            return 'FF4 VIR enabled for this chat.';
        }, 'Enable FF4 VIR for the current chat.');
        reg('virsheet', async (args, value) => sheetDirective('sheet', value), 'Ask AI for a full VIR identity sheet. Usage: /virsheet <Name>');
        reg('virquick', async (args, value) => sheetDirective('quick', value), 'Ask AI for a compact visual VIR sheet. Usage: /virquick <Name>');
        reg('virrepair', async (args, value) => sheetDirective('repair', value), 'Ask AI to repair weak/missing VIR fields. Usage: /virrepair <Name>');
        reg('virdetail', async (args, value) => sheetDirective('detail', value), 'Ask AI to enrich every VIR field with micro-anchors (6-10 per field) to lock pic-to-pic consistency. Usage: /virdetail <Name>');
        // v5.5 — virshow / virexport / virimport / virarchive / virrestore
        reg('virshow',    virshowCmd,    'Show stored VIR fields for a character. Usage: /virshow <Name>');
        reg('virexport',  virexportCmd,  'Copy current chat\'s VIR world to clipboard as JSON. Usage: /virexport');
        reg('virimport',  virimportCmd,  'Import JSON into current chat\'s VIR world. Usage: /virimport <json>  (or paste then /virimport)');
        reg('virarchive', virarchiveCmd, 'Copy a VIR entry to the global archive world. Usage: /virarchive <Name>');
        reg('virrestore', virrestoreCmd, 'Restore a character from the archive into this chat. Usage: /virrestore <Name>');
        reg('vir-mode', async (args, value) => {
            const v = String(value || '').trim().toLowerCase();
            if (/^(?:two|2|dual)$/.test(v)) await setReplyMode('two');
            else if (/^(?:one|1|single)$/.test(v)) await setReplyMode('one');
            const pair = twoPassPair();
            const text = replyMode() === 'two'
                ? (pair ? `Reply mode: two requests (story preset "${pair.two}", picture rules "${pair.pic}").` : `Reply mode: two requests, but the preset "${activePresetName()}" has no pair, so it runs as one request.`)
                : 'Reply mode: one request.';
            if (typeof toastr !== 'undefined') toastr.info(text, 'FF4 VIR');
            return text;
        }, 'Switch between one request per reply and two (story, then pictures). Usage: /vir-mode one · /vir-mode two · /vir-mode (shows the mode)');
        reg('pic-pass', async (args, value) => {
            if (/^(cancel|stop)$/i.test(String(value || '').trim())) {
                const did = picPassUserCancel();
                const said = did ? 'Request 2 cancelled. Nothing was written for this reply.' : 'Request 2 is not running.';
                if (typeof toastr !== 'undefined') toastr.info(said, 'FF4 VIR');
                return said;
            }
            const r = await picPassRetry();
            const text = r?.ok ? `Request 2 done: ${r.placed} picture prompt(s) placed${r.left ? `, ${r.left} still missing` : ''}, ${r.packets} state update(s).` : (r?.reason || 'request 2 did not run');
            if (typeof toastr !== 'undefined') (r?.ok ? toastr.success : toastr.warning)(text, 'FF4 VIR');
            return text;
        }, 'Two-request mode: run request 2 (state update + picture prompts) again for the last reply, or stop the one that is running. Usage: /pic-pass · /pic-pass cancel');
        reg('vir-rewind', async (args, value) => {
            const words = String(value || '').trim().split(/\s+/).filter(Boolean);
            const stop = words.some(w => /^stop$/i.test(w));
            const n = words.find(w => /^\d+$/.test(w));
            const r = await withVirLock(() => virRewind(n === undefined ? undefined : Number(n), { replay: !stop }));
            const text = r.ok ? `VIR is back to the state before message ${r.id}${r.replayed ? `; ${r.replayed} later replies applied again` : ''}.` : r.reason;
            if (typeof toastr !== 'undefined') (r.ok ? toastr.success : toastr.warning)(text, 'FF4 VIR');
            return text;
        }, 'Take back a reply\'s VIR changes. Usage: /vir-rewind (newest backed-up reply) · /vir-rewind 42 (message 42; later replies are applied again) · /vir-rewind 42 stop (later replies are not applied again)');
        reg('vircolors',  vircolorsCmd, 'Toggle dialogue colour CSS. Usage: /vircolors  (or  /vircolors on / off)');
        log('Slash commands registered');
    } catch (e) {
        warn('Slash command registration failed', e);
    }
}

async function reapplyTiers() {
    const worldName = currentWorldName();
    if (!worldName) return;
    const data = await loadWorldInfo(worldName);
    if (!data) return;
    const st = settings();
    const pinned = getPinnedSet(worldName);
    const recall = new Set(Object.keys(recallOf(worldName)));
    // Keep the characters that are on scene right now (ACTIVE tier flags set
    // by the last packet). Passing an empty set here demoted every unpinned
    // on-scene character to keyword-only each time someone clicked Pin.
    const activeNames = new Set(characterEntries(data)
        .filter(([, entry]) => entry?.order === TIER.ACTIVE.order && entry?.depth === TIER.ACTIVE.depth)
        .map(([, entry]) => characterEntryName(entry))
        .filter(Boolean));
    setActiveFlags(data, activeNames, pinned, recall);
    ensureFF4StateEntry(data);
    rebuildRosterEntry(data);
    rebuildPicBlockEntry(data);
    ensureSchemaEntry(data);        // v6 §3.2
    ensureRecoveryEntry(data);      // v6 §3.2
    await saveWorldInfo(worldName, data, true);
    await updateWorldInfoList();
}

// ============================================================================
// UI
// ============================================================================
function escapeHtml(str) {
    return String(str).replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
}
function $(id) { return document.getElementById(id); }

// Real token counts per card (ST tokenizer), cached by content so the panel
// refresh does not re-tokenize unchanged cards.
const _entryTokenCache = new Map();
async function countEntryTokens(content) {
    const text = String(content || '');
    if (!text) return 0;
    const key = hashString(text) + ':' + text.length;
    if (_entryTokenCache.has(key)) return _entryTokenCache.get(key);
    let n;
    try { n = await getTokenCountAsync(text); } catch { n = estimateTokens(text); }
    if (_entryTokenCache.size > 500) _entryTokenCache.clear();
    _entryTokenCache.set(key, n);
    return n;
}

async function buildDiagnosticsSnapshot() {
    const worldName = currentWorldName();
    const st = settings();
    const chatOverrides = getChatOverrides();
    const snapshot = {
        version: VERSION,
        chatId: getCurrentChatId?.() || '',
        worldName,
        enabled: !!st.enabled,
        chatDisabled: chatOverrides.disabled,
        chatTemplateOverride: chatOverrides.templateMode || '',
        contractInjection: st.contractInjection === true,
        templateMode: getEffectiveTemplate(),
        profile: getProfile(),
        depths: { contract: VIR_CONTRACT_DEPTH, priority: VIR_PRIORITY_DEPTH },
        missStreak: st.consecutiveMisses || 0,
        totalMisses: st.totalMisses || 0,
        sessionPackets: sessionPacketCount,
        lastSyncStatus: st.lastSyncStatus || 'No sync yet',
        recentWarnings: st.recentWarnings || [],
        tokenEstimate: 0,
        characters: [],
    };
    if (!worldName) return snapshot;
    try {
        const data = await loadWorldInfo(worldName);
        if (!data) return snapshot;
        const pinned = getPinnedSet(worldName);
        const recall = recallOf(worldName);
        let totalTokens = 0;
        for (const [, entry] of characterEntries(data)) {
            const name = characterEntryName(entry);
            if (!name) continue;
            const constant = entry.constant !== false && !entry.disable;
            const content = String(entry.content || '');
            const tokens = await countEntryTokens(content);
            if (constant) totalTokens += tokens;
            const tierInfo = getCharacterTierInfo(entry, name, pinned, recall);
            snapshot.characters.push({
                name,
                tier: tierInfo.tier.replace(/\d+$/, ''),
                reason: constant && isUserVirEntry(entry) ? `${tierInfo.reason}; user entry constant` : tierInfo.reason,
                order: entry.order,
                depth: entry.depth,
                constant,
                disabled: !!entry.disable,
                tokens,
                shape: entryRenderShape(content),
                content,
            });
        }
        snapshot.tokenEstimate = totalTokens;
    } catch (e) {
        snapshot.recentWarnings = [`Diagnostics failed: ${e.message}`, ...snapshot.recentWarnings].slice(0, MAX_RECENT_WARNINGS);
    }
    return snapshot;
}

async function copyVirDebugReport() {
    const report = await buildDiagnosticsSnapshot();
    const text = JSON.stringify(report, null, 2);
    try {
        await navigator.clipboard.writeText(text);
        toastr.success('VIR debug report copied.', 'FF4 VIR');
    } catch {
        console.log(`[${EXT}] debug report`, report);
        toastr.warning('Clipboard unavailable; report printed to console.', 'FF4 VIR');
    }
}

// Bridge for st-image-auto-generation's rescue pic: a reply that emitted no
// pic tag gets one built from VIR, and without this it had no room to put the
// characters in ("Safe for work. 1 person is in the picture.").
window.ff4VirGetScene = async function ff4VirGetScene() {
    if (isVirDisabledForChat()) return null;
    const worldName = currentWorldName();
    if (!worldName) return null;
    try {
        const data = await loadWorldInfo(worldName);
        const entry = data ? findSceneEntry(data) : null;
        if (!entry) return null;
        const scene = parseSceneEntry(entry.content || '');
        return {
            tone: scene.tone,
            location: scene.location,
            time: scene.time,
            setting: scene.setting,
            props: scene.props,
            light: scene.light,
            shot: scene.shot,
            positions: scene.positions,
            stacks: scene.stacks || {},
        };
    } catch (e) {
        warn('ff4VirGetScene failed:', e?.message);
        return null;
    }
};

window.ff4VirGetProfile = () => getProfile();
// 6.13.0: the image extension asks this before it puts full picture prompts back into the outgoing prompt.
window.ff4VirTwoPassActive = () => twoPassActive();
window.ff4VirRerenderProfile = () => rerenderCurrentWorldForProfile();
window.ff4VirUpdateStatus = () => updateStatus();
window.ff4VirFollowPreset = (presetName) => followPreset(presetName);
// ── Orphan lorebook cleanup ─────────────────────────────────────────────────
// Every chat that was ever opened got its own "FF4 VIR - ..." lorebook; when
// the chat is deleted the lorebook stays. The scan lists every chat that still
// exists (one request per character plus the group chat lists) and marks a
// VIR lorebook as orphaned when its recorded chat is gone. The current chat's
// lorebook and lorebooks with no recorded chat are never deleted.
async function listAllChatIds(ctx = getContext()) {
    const ids = new Set();
    const chars = Array.isArray(ctx?.characters) ? ctx.characters : [];
    for (let i = 0; i < chars.length; i++) {
        try {
            const chats = await getPastCharacterChats(i);
            for (const c of chats || []) {
                const fn = String(c?.file_name || '');
                if (fn) ids.add(fn.replace(/\.jsonl$/i, ''));
            }
        } catch (e) { warn(`chat list failed for character ${i}:`, e?.message || e); }
    }
    for (const g of Array.isArray(ctx?.groups) ? ctx.groups : []) {
        for (const id of Array.isArray(g?.chats) ? g.chats : []) ids.add(String(id));
    }
    return ids;
}
function pruneWorldRecords(world) {
    const st = settings();
    for (const key of ['worldChatMap', 'pinnedCharacters', 'recallCharacters']) {
        if (st[key] && typeof st[key] === 'object' && world in st[key]) delete st[key][world];
    }
}
async function scanOrphanVirWorlds(opts = {}) {
    const chatIds = opts.chatIds || await listAllChatIds(opts.ctx);
    const st = settings();
    const map = st.worldChatMap || {};
    const current = currentWorldName();
    const onDisk = (world_names || []).filter(isVirWorldName);
    const orphans = [], unmapped = [];
    for (const w of onDisk) {
        if (w === current) continue;
        const chatId = mappedChatId(map[w]);
        if (!chatId) { unmapped.push(w); continue; }
        if (!chatIds.has(String(chatId))) orphans.push(w);
    }
    // Bookkeeping for lorebooks that are already gone from disk.
    const stale = new Set();
    for (const key of ['worldChatMap', 'pinnedCharacters', 'recallCharacters']) {
        for (const w of Object.keys(st[key] || {})) {
            if (isVirWorldName(w) && !(world_names || []).includes(w)) stale.add(w);
        }
    }
    return { orphans, unmapped, staleMapEntries: [...stale], chats: chatIds.size, worlds: onDisk.length };
}
function toBase64Utf8(text) {
    const bytes = new TextEncoder().encode(text);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(bin);
}
// One JSON bundle of the lorebooks about to be deleted, saved to user/files
// through ST's upload endpoint, so the cleanup can be undone by hand.
async function backupVirWorlds(names) {
    const worlds = {};
    for (const n of names) {
        try { worlds[n] = await loadWorldInfo(n); } catch (e) { warn(`backup read failed for ${n}:`, e?.message || e); }
    }
    const name = `ff4-vir-orphans-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
    const body = JSON.stringify({ name, data: toBase64Utf8(JSON.stringify({ createdAt: new Date().toISOString(), worlds })) });
    const res = await fetch('/api/files/upload', { method: 'POST', headers: getRequestHeaders(), body });
    if (!res.ok) throw new Error(`backup upload failed (${res.status})`);
    const json = await res.json().catch(() => ({}));
    return json?.path || name;
}
async function cleanOrphanVirWorlds(opts = {}) {
    const scan = opts.scan || await scanOrphanVirWorlds(opts);
    const result = { ...scan, deleted: 0, pruned: 0, backupPath: '' };
    if (!scan.orphans.length && !scan.staleMapEntries.length) {
        if (opts.silent !== true && typeof toastr !== 'undefined') toastr.info(`No orphan VIR lorebooks: ${scan.worlds} lorebooks checked against ${scan.chats} chats${scan.unmapped.length ? ` (${scan.unmapped.length} with no recorded chat were left alone)` : ''}.`, 'FF4 VIR');
        return result;
    }
    if (opts.confirm !== false) {
        const html = `<b>${scan.orphans.length}</b> VIR lorebook${scan.orphans.length === 1 ? '' : 's'} belong to chats that no longer exist (${scan.worlds} checked against ${scan.chats} chats).`
            + (scan.staleMapEntries.length ? `<br>${scan.staleMapEntries.length} stale settings record${scan.staleMapEntries.length === 1 ? '' : 's'} for lorebooks already gone will be removed.` : '')
            + (scan.unmapped.length ? `<br>${scan.unmapped.length} lorebook${scan.unmapped.length === 1 ? '' : 's'} with no recorded chat will be left alone.` : '')
            + '<br><br>The deleted lorebooks are first saved as one JSON bundle under <code>user/files/</code>. Delete them?';
        let ok = false;
        try {
            ok = typeof Popup?.show?.confirm === 'function' ? await Popup.show.confirm('Clean orphan VIR lorebooks', html) : confirm(html.replace(/<[^>]+>/g, ''));
        } catch { ok = confirm(`Delete ${scan.orphans.length} orphan VIR lorebooks?`); }
        if (!ok) return { ...result, cancelled: true };
    }
    if (scan.orphans.length && opts.backup !== false) result.backupPath = await backupVirWorlds(scan.orphans);
    for (const w of scan.orphans) {
        try {
            const ok = await deleteWorldInfo(w);
            if (ok !== false) result.deleted++;
            pruneWorldRecords(w);
        } catch (e) { warn(`delete failed for ${w}:`, e?.message || e); }
    }
    for (const w of scan.staleMapEntries) { pruneWorldRecords(w); result.pruned++; }
    saveSettingsDebounced();
    try { await updateWorldInfoList(); } catch { /* ignore */ }
    log(`orphan cleanup: deleted ${result.deleted}, pruned ${result.pruned}, backup ${result.backupPath || 'none'}`);
    if (opts.silent !== true && typeof toastr !== 'undefined') {
        toastr.success(`Deleted ${result.deleted} orphan lorebook${result.deleted === 1 ? '' : 's'}${result.pruned ? `, pruned ${result.pruned} stale record${result.pruned === 1 ? '' : 's'}` : ''}.${result.backupPath ? ` Backup: ${result.backupPath}` : ''}`, 'FF4 VIR', { timeOut: 8000 });
    }
    return result;
}

// ── 6.10.0: send outfit and room once ─────────────────────────────────────────
// The [PIC_BLOCK] already carries each person's wears line (PIC_WEAR/PIC_BARE) and the room words (SETTING/PROPS/LIGHT),
// so at prompt time only the card and scene copies lose those rows. Lorebook files and stored rows are never changed:
// entries in the loaded lists are replaced by shallow copies. OUTFIT/UNDERWEAR/ACCESSORY rows stay (hidden underwear
// and raw garment names live only there).
const STATE_ONCE_SCENE_USE = 'USE: SETTING, PROPS and LIGHT are in the [PIC_BLOCK], copied into every pic; POSITION/STACK = live placement; LAST_SHOT = previous camera; FACT = open continuity.';
/** Lower-cased names whose pic-block line is a wears sentence or "is completely nude" (not the "not itemised/stored" fallback). */
function stateOnceNames(picBlockContent) {
    const names = new Set();
    for (const line of String(picBlockContent || '').split('\n')) {
        const m = line.match(/^([^\n(]+?) (?:wears |is completely nude)/);
        if (m) names.add(m[1].trim().toLowerCase());
    }
    return names;
}
/** Card text without its PIC_WEAR / PIC_BARE rows. */
function stateOnceFilterCard(content) {
    return String(content || '').split('\n').filter(l => !/^\s*PIC_(?:WEAR|BARE):/.test(l)).join('\n');
}
/** Scene text without SETTING / PROPS / LIGHT rows; its USE line points at the [PIC_BLOCK]. */
function stateOnceFilterScene(content) {
    return String(content || '').split('\n')
        .filter(l => !/^\s*(?:SETTING|PROPS|LIGHT):/.test(l))
        .map(l => /^USE: SETTING = /.test(l) ? STATE_ONCE_SCENE_USE : l)
        .join('\n');
}
/** Replaces entries in the loaded lists (arrays) with filtered copies. Returns how many entries were replaced. */
function applyStateOnce(lists) {
    const s = settings();
    if (s.enabled !== true || s.picBlockInjection === false || s.stateOnce === false) return 0;
    const all = (Array.isArray(lists) ? lists : []).filter(Array.isArray);
    let block = '';
    for (const list of all) {
        for (const e of list) {
            if (e?.comment === PICBLOCK_ENTRY_COMMENT && !e.disable && String(e.content || '').trim()) { block = String(e.content); break; }
        }
        if (block) break;
    }
    if (!block) return 0;
    const names = stateOnceNames(block);
    const sceneLine = /^SCENE:/m.test(block);
    let changed = 0;
    for (const list of all) {
        for (let i = 0; i < list.length; i++) {
            const e = list[i];
            if (!e || typeof e.content !== 'string') continue;
            let next = e.content;
            const head = e.content.match(/^\s*\[ACTIVE VIR:\s*([^\]]+)\]/);
            if (head) {
                if (names.has(head[1].trim().toLowerCase())) next = stateOnceFilterCard(e.content);
            } else if (sceneLine && e.comment === SCENE_ENTRY_COMMENT) {
                next = stateOnceFilterScene(e.content);
            }
            if (next !== e.content) { list[i] = { ...e, content: next }; changed++; }
        }
    }
    return changed;
}

// ── 6.21.0: slim cards + cache-friendly depth ─────────────────────────────────
// Prompt-time copies only, like 6.10.0: lorebook files, stored rows and the HUD keep everything.
// Measured 2026-12-24 (deeprelay, DeepSeek 4.1 flash, three people): the VIR entries were about 3.5k uncached tokens a
// turn, and each person's look and clothes words went out three times (picture-block sentence, PIC_LOOK row, field rows).
// A row is dropped ONLY when every word group in it already stands in that person's picture-block lines.
const SLIM_FIELD_ROW_RE = /^(PIC_LOOK|PIC_LOOK_SHORT|PIC_SCALE|PIC_IDENTITY|IDENTITY|GENDER|ETHNICITY|AGE_VISIBLE|SIZE_CLASS|HEIGHT_VISUAL|BODY_MATERIAL|HAIR|EYES|FACE_FEATURES|FACIAL_HAIR|BROW_LASH|LIPS_TEETH|SKIN\/FUR\/SCALES|BODY|HANDS_FEET|NON-HUMAN|MARKS):\s*(.*)$/;
const SLIM_LIST_ROW_RE = /^(?:OUTFIT|ACCESSORY) \d+:\s*(.*)$/;
const SLIM_SKIP_FRAGMENT_RE = /^(?:humans?|(?:an? )?original character)$/i;
const SLIM_USE_LINE = "USE: each person's two lines above go word for word into every picture that shows them (clothes changed in this reply: the new wears sentence, sent as outfit in the vir), then pose, hands and eyes; room from SCENE and PROPS; light fits NOW. NOW is the last reply's clock: when the newest message moves time on, the header, the room and the light follow the new moment.";
const SLIM_SIZE_TAIL = " Size words go in the shot sentence; a body-part anchor (a head shorter = head top level with the taller one's chin; smaller = chest or hip) ONLY while both stand upright, never for anyone kneeling, sitting, lying, bent over or carried.";
const slimEsc = t => String(t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Lower-cased picture-block lines of one person, or '' unless both an identity line and a wears (or nude) line are there. */
function slimPersonText(block, name) {
    const n = String(name || '').trim();
    if (!n) return '';
    const nameRe = new RegExp('(^|[^A-Za-z])' + slimEsc(n) + '($|[^A-Za-z])', 'i');
    let look = false, wear = false;
    const out = [];
    for (const line of String(block || '').split('\n')) {
        const idm = line.match(/^(.+?) is an? /);
        if (idm && nameRe.test(idm[1]) && !/ is the player/.test(line)) { look = true; out.push(line); continue; }
        if (line.startsWith(n + ' wears ') || line.startsWith(n + ' is completely nude')) { wear = true; out.push(line); continue; }
        if (line.startsWith(n + ' tag: ') || line.startsWith(n + ' tags: ')) out.push(line);
    }
    return look && wear ? out.join('\n').toLowerCase() : '';
}
/** True when every comma or semicolon separated word group of value stands in text as whole words. */
function slimCovered(value, text) {
    const frags = String(value || '').split(/\s*[,;]\s*/).map(f => f.trim().replace(/\.+$/, '')).filter(f => f && !SLIM_SKIP_FRAGMENT_RE.test(f));
    if (!frags.length) return false;
    return frags.every(f => {
        const low = f.toLowerCase();
        if (low === 'female') return /(^|[^a-z])woman($|[^a-z])/.test(text);
        if (low === 'male') return /(^|[^a-z])man($|[^a-z])/.test(text);
        return new RegExp('(^|[^a-z])' + slimEsc(low) + '($|[^a-z])').test(text);
    });
}
/** One card's prompt copy without the rows its picture-block lines already carry. */
function slimFilterCard(content, personText, blockText, rosterTalk) {
    const kept = [];
    for (const line of String(content || '').split('\n')) {
        const t = line.trim();
        if (t === 'PIC rows are copied into pictures; prose uses the facts, not the wording.') continue;
        if (/^PIC_ROLE: player\./.test(t)) { kept.push('PIC_ROLE: player.'); continue; }
        if (rosterTalk && /^TALK:/.test(t)) continue;
        // the short identity line is the one to copy: the full PIC_LOOK row beside it would be copied instead
        if (personText && settings().shortLookKrea && /^PIC_LOOK:/.test(t)) continue;
        const f = t.match(SLIM_FIELD_ROW_RE);
        if (f) {
            const scope = f[1] === 'PIC_SCALE' || f[1] === 'HEIGHT_VISUAL' ? blockText : personText;
            if (slimCovered(f[2], scope)) continue;
        }
        const l = t.match(SLIM_LIST_ROW_RE);
        if (l && l[1].trim() && personText.includes(l[1].trim().toLowerCase())) continue;
        kept.push(line);
    }
    // a "# PIC" or "# IDENTITY" header with nothing left under it goes too
    return kept.filter((line, i) => !(/^#\s/.test(line.trim()) && (i + 1 >= kept.length || /^(?:#\s|\[\/)/.test(kept[i + 1].trim())))).join('\n');
}
/** The picture block's prompt copy with its three instruction lines in their short wording. */
function slimFilterPicBlock(content) {
    return String(content || '')
        .replace(/^USE: every picture that shows a person carries[^\n]*$/m, SLIM_USE_LINE)
        .replace(/^\((.+?) is the player\. Every picture[^\n]*\)$/m, "($1 is the player: both lines in every picture that names or shows $1; only a view from $1's eyes leaves them out.)")
        .replace(/^(SIZE: .*?) Every picture with both keeps the size words[^\n]*$/m, '$1' + SLIM_SIZE_TAIL);
}
/** Replaces entries in the loaded lists with slim copies. Returns how many entries were replaced. */
function applySlimCards(lists) {
    const s = settings();
    if (s.enabled !== true || s.picBlockInjection === false || s.slimCards === false) return 0;
    const all = (Array.isArray(lists) ? lists : []).filter(Array.isArray);
    let block = '', roster = '';
    for (const list of all) for (const e of list) {
        if (!e || e.disable || typeof e.content !== 'string') continue;
        if (!block && e.comment === PICBLOCK_ENTRY_COMMENT && e.content.trim()) block = e.content;
        if (!roster && e.comment === 'FF4 VIR Roster') roster = e.content;
    }
    if (!block) return 0;
    const blockText = block.toLowerCase();
    const talkAt = roster.indexOf('TALK NOW');
    const talkPart = talkAt >= 0 ? roster.slice(talkAt) : '';
    let changed = 0;
    for (const list of all) {
        for (let i = 0; i < list.length; i++) {
            const e = list[i];
            if (!e || typeof e.content !== 'string') continue;
            let next = e.content;
            const head = e.content.match(/^\s*\[ACTIVE VIR:\s*([^\]]+)\]/);
            if (head) {
                const name = head[1].trim();
                const personText = slimPersonText(block, name);
                if (personText) next = slimFilterCard(e.content, personText, blockText, talkPart.includes('\n- ' + name + ' ('));
            } else if (e.comment === PICBLOCK_ENTRY_COMMENT) {
                next = slimFilterPicBlock(e.content);
            }
            if (next !== e.content) { list[i] = { ...e, content: next }; changed++; }
        }
    }
    return changed;
}
/** Cards and scene that sit at depth 2 or deeper go out at depth 1, in front of the picture block (order below 43). */
function applyCacheDepth(lists) {
    const s = settings();
    if (s.enabled !== true || s.cacheDepth === false) return 0;
    let changed = 0;
    for (const list of (Array.isArray(lists) ? lists : []).filter(Array.isArray)) {
        for (let i = 0; i < list.length; i++) {
            const e = list[i];
            if (!e || typeof e.content !== 'string' || Number(e.position) !== 4 || !(Number(e.depth) >= 2)) continue;
            const ours = /^\s*\[ACTIVE VIR:/.test(e.content) || e.comment === SCENE_ENTRY_COMMENT;
            if (!ours) continue;
            const order = Number(e.order) || 70;
            list[i] = { ...e, depth: 1, order: order >= 80 ? 39 : Math.max(1, Math.min(42, order - 30)) };
            changed++;
        }
    }
    return changed;
}
// ── end 6.21.0 slim cards ─────────────────────────────────────────────────────

// Internal helpers exposed for diagnostics and the node harness.
window.ff4VirApi = {
    // 6.16.0
    replyHeader, storyDayNumber, storyNightNumber, clockMinutes, storyElapsed, fillSceneClockFromHeader, latestClocks, lastDayJump, openDayQuestion,
    buildDayDriftLines, stampOutfitDates, dayOutfitFromPics, timeJumpPhrase, buildTimeJumpLine, applyTimeJump, keepSecretFacts, namedAsBodyOnly,
    processSyncPacket: (sync) => processSyncPacket(sync), notePicDriftForMessage, updateSceneEntry, renderSceneEntry,
    // 6.10.0
    applyStateOnce, stateOnceNames, stateOnceFilterCard, stateOnceFilterScene, findCharacterEntry,
    // 6.21.0
    applySlimCards, applyCacheDepth, slimPersonText, slimCovered, slimFilterCard, slimFilterPicBlock,
    parsePacket, repairNameList, outfitFromPicSentence, fillOutfitFromPics,
    scanOrphans: (opts = {}) => scanOrphanVirWorlds(opts),
    cleanOrphans: (opts = {}) => cleanOrphanVirWorlds({ silent: true, ...opts }),
    settings, noteSyncStatus, reapplyTiers, syncRecoveryEntry,
    pinCharacter: (world, name) => pinCharacter(world, name),
    unpinCharacter: (world, name) => unpinCharacter(world, name),
    recallOf, recallForWrite, getPinnedSet,
    currentWorldName,
    onGenerationStarted: (...a) => onGenerationStartedForMisses(...a),
    onGenerationEnded: () => handleGenerationEnded(),
    rerenderForTemplate: (notify = false) => rerenderCurrentWorldForTemplate(notify),
    rowAction: (action, name, opts = {}) => runRowAction(action, name, { silent: true, ...opts }),
    refreshViaAI: (name, opts = {}) => refreshCharacterViaAI(name, opts),
    diagnostics: () => buildDiagnosticsSnapshot(),
    // Row builders for the harness and for checking a stored character's rows without a chat.
    buildPicLookLine, buildPicLookShortLine, buildPicWearLine, buildPicBareLine, ownBodyCondition,
    // 6.13.0
    picPassSendBlocked, replyHasSceneHeader, picPassLine: () => ({ ..._passState }), picPassUnfinished, picPassReconcile, picPassResumeCheck: picPassReconcile,
    picPassPending, picPassRestoreContinued, picPassHolding: () => _sendWaiting, picPassUserCancel, picPassInterceptor: ff4VirGenerateInterceptor, picPassTrimCard, parseAnswer, earlierFor, earlierText,
    replyMode, setReplyMode, twoPassPair, twoPassActive, applyTwoPassFilter, applyReplyMode, picPass, picPassRetry, picPassRules, picPassCard,
    // 6.12.0
    history: () => virHistory(), rewind: (n, opts) => withVirLock(() => virRewind(n, opts)), flatCharToNested,
    onMessageSwiped: (id) => withVirLock(() => historyOnSwiped(id)), onMessageDeleted: () => withVirLock(() => historyOnDeleted()),
    // 6.9.1
    reconcileCarriedProps, mergePieceFields, mergePieceList, isSetDownPiece, samePieceObject, pieceObject, parseSceneEntry, findSceneEntry,
    // 6.9.0
    events: VIR_EVENTS, entryVir, measurePicDrift, seedUserPersonaVir, personaToVir, speciesTags, buildPicBlockLines, buildPicBlockContent, buildPicBlockSizeLine, buildPicBlockNowLines, dayPart, rebuildPicBlockEntry, describePicDrift,
};
window.ff4VirGetPicCopies = async function ff4VirGetPicCopies(names = []) {
    if (isVirDisabledForChat()) return {};
    const worldName = currentWorldName();
    if (!worldName) return {};
    const wanted = new Set((Array.isArray(names) ? names : String(names || '').split(','))
        .map(n => canonicalizeName(String(n || '').trim()).canonical.toLowerCase())
        .filter(Boolean));
    try {
        const data = await loadWorldInfo(worldName);
        if (!data) return {};
        const st = settings();
        const pinned = getPinnedSet(worldName);
        const recall = recallOf(worldName);
        const out = {};
        for (const [, entry] of characterEntries(data)) {
            const name = characterEntryName(entry);
            if (!name) continue;
            if (wanted.size && !wanted.has(name.toLowerCase())) continue;
            const vir = entryVir(entry);
            const wearRow = buildPicWearLine(vir);
            const constant = entry.constant !== false && !entry.disable;
            const tier = getCharacterTierInfo(entry, name, pinned, recall).tier.replace(/\d+$/, '');
            out[name] = {
                name,
                tier,
                constant,
                pic_identity: buildPicIdentity(name, vir) || name,
                // The image extension rewrites each "<Name> is ..." sentence to
                // these rows, so a paraphrase cannot change the face.
                look: buildPicLookLine(name, vir),
                look_short: buildPicLookShortLine(name, vir),
                tag: buildPicTagLine(name, vir),
                // 6.9.0: clothes rows, gender and the ready-to-copy lines, for diagnostics, the viewer and the harness.
                wear: wearRow,
                bare: buildPicBareLine(vir),
                nude: /^completely nude\b/i.test(wearRow),
                gender: genderPronoun(vir),
                block: buildPicBlockLines(name, vir),
                profile: getProfile(),
                player: isPlayerName(name),
                pic_copy: buildPicParagraph(name, vir) || extractPicCopy(entry.content || ''),
                source: canonicalSourceName(vir),
            };
        }
        return out;
    } catch (e) {
        warn('ff4VirGetPicCopies failed', e);
        return {};
    }
};

function renderSettings() {
    if ($('ff4_vir_settings')) return;
    $('extensions_settings')?.insertAdjacentHTML('beforeend', `
        <div id="ff4_vir_settings" class="ff4-vir-panel">
            <div class="inline-drawer">
                <div class="inline-drawer-toggle inline-drawer-header">
                    <b>FF4 VIR Lorebook Sync</b>
                    <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
                </div>
                <div class="inline-drawer-content">
                    <div class="ff4-vir-subtitle">v${VERSION} — Dynamic character tracking · Auto-injected contract</div>

                    <label class="ff4-vir-tog" title="Master toggle. Disabling stops all extension activity."><input id="ff4_vir_enabled" type="checkbox"> <span>Enabled</span></label>
                    <label class="ff4-vir-tog" title="Smart tiers: character VIR entries stay keyword-triggered, but their order/depth follows pinned, active, and recall state. The seeded {{user}} entry may stay constant."><input id="ff4_vir_smart_tiers" type="checkbox"> <span>Smart dynamic tiers (recommended)</span></label>
                    <label class="ff4-vir-tog" title="Strip the AI's emitted vir packet from the visible chat so prose stays clean."><input id="ff4_vir_auto_hide" type="checkbox"> <span>Auto-hide synced packets</span></label>
                    <label class="ff4-vir-tog" title="Legacy: inject this extension's own VIR contract as an extension prompt every generation. Keep OFF when your preset carries its own VIR schema (both Anima and Krea2 presets do); on, the model gets two contracts that disagree."><input id="ff4_vir_contract" type="checkbox"> <span>Legacy contract injection (preset has no VIR schema)</span></label>
                    <label class="ff4-vir-tog" title="Keep the always-on 'FF4 VIR Rules' lorebook entry, which holds this extension's own VIR contract (~2200 tokens per turn). Leave OFF when your preset already has its own VIR schema, or the model receives two contracts that disagree."><input id="ff4_vir_rules_entry" type="checkbox"> <span>Contract lorebook entry (preset has no VIR schema)</span></label>

                    <label class="ff4-vir-tog" title="Auto-create a pinned VIR entry from your active persona description so {{user}} is tracked alongside NPCs. The AI never emits a vir packet for the user — this bridges that gap."><input id="ff4_vir_seed_user" type="checkbox"> <span>Track user persona ({{user}})</span></label>
                    <label class="ff4-vir-tog" title="Keep a ready-to-copy [PIC_BLOCK] lorebook entry at depth 1: the final identity and wears sentences of everyone on scene, the SCENE/LIGHT words, and feedback when the last reply's pictures strayed from the stored rows. The extension never rewrites the model's picture prompts."><input id="ff4_vir_pic_block" type="checkbox"> <span>Ready-to-copy picture block (depth 1)</span></label>
                    <label class="ff4-vir-tog" title="At prompt time only, the character cards drop their PIC_WEAR/PIC_BARE rows and the scene drops SETTING/PROPS/LIGHT, because the picture block carries them. Lorebook files are not changed."><input id="ff4_vir_state_once" type="checkbox"> <span>Send outfit and room once (picture block carries them)</span></label>
                    <label class="ff4-vir-tog" title="At prompt time only, a character card drops every row whose words already stand in that person's two picture-block lines (look, clothes, accessories), and the picture block's instruction lines use a shorter wording. About 700 to 1,200 fewer tokens per turn. Lorebook files are not changed; switch off to send the full cards again."><input id="ff4_vir_slim_cards" type="checkbox"> <span>Send look and clothes once (slim cards)</span></label>
                    <label class="ff4-vir-tog" title="At prompt time only, character cards and the scene go out at depth 1 instead of depth 2, in front of the picture block. The provider's prefix cache then keeps one more exchange of the chat on every turn. Lorebook files are not changed."><input id="ff4_vir_cache_depth" type="checkbox"> <span>Cache-friendly depth (cards and scene at depth 1)</span></label>
                    <label class="ff4-vir-tog" title="Krea2 / MOSS profile only. On: the picture block gives each person the short identity line the Anima profile already uses (age, origin, skin, hair, eyes, face shape, breasts and build) instead of the full one with cheekbones, nose, jaw, brows, lashes and lips. Each picture prompt gets about 25 tokens shorter per person. Test on MOSS (3 shots, full against short, same seed): the same woman and man in every pair. Switching it in a running chat can change small things once (the fringe). Off: the full line, as before."><input id="ff4_vir_short_look_krea" type="checkbox"> <span>Short identity line for Krea2 / MOSS pictures</span></label>
                    <label class="ff4-vir-tog" title="On: an original character's two picture lines start with the short name (Lissy is ...). A character from a real show, game or book keeps the full name and source. Reason: a full name whose surname is another person's first name (Lissy Varkey beside her husband Varkey) made the image model swap people. Off: the full name, as before."><input id="ff4_vir_short_name_originals" type="checkbox"> <span>Short name for original characters in pictures</span></label>
                    <label class="ff4-vir-tog" title="When your newest message says time passed (2 days passed, next morning, no reply for a week), the model gets one line asking for a new scene: new hour, place and clothes, with what happened meanwhile. After a new story day the picture block also asks whether the stored clothes still hold, and clothes that all pictures of a reply agree on are stored. Off: none of this is sent; the story date is still kept."><input id="ff4_vir_story_clock" type="checkbox"> <span>Story clock: new scene, place and clothes after a time jump</span></label>

                    <div class="ff4-vir-mode-row" title="One request: the reply carries the story, the picture prompts and the VIR packet, as before. Two requests: the reply is story only with &lt;pic&gt; markers, and a second request writes the VIR packet and the picture prompts for it. Switching selects the matching preset for you; a preset without a pair always runs as one request.">
                        <label for="ff4_vir_reply_mode"><b>Reply mode</b></label>
                        <select id="ff4_vir_reply_mode" class="text_pole widthNatural">
                            <option value="one">One request (current)</option>
                            <option value="two">Two requests (story, then pictures)</option>
                        </select>
                        <span id="ff4_vir_reply_mode_hint" class="ff4-vir-muted ff4-vir-mode-hint"></span>
                    </div>
                    <div class="ff4-vir-mode-row ff4-vir-pass-row" title="Two-request mode only. Unticked: request 2 goes to the same connection and model as the story. Ticked: request 2 goes to the connection profile chosen here (its own provider, model and key); the story request is not changed.">
                        <label class="checkbox_label" for="ff4_vir_pass_reroute"><input type="checkbox" id="ff4_vir_pass_reroute"><b>Request 2 on another connection</b></label>
                        <select id="ff4_vir_pass_profile" class="text_pole"></select>
                    </div>
                    <div class="ff4-vir-mode-row ff4-vir-pass-row" id="ff4_vir_pass_model_row" style="display:none" title="The model request 2 uses on the connection chosen above. The list comes from that provider. The first entry is the model saved in the connection profile.">
                        <label for="ff4_vir_pass_model"><b>Request 2 model</b></label>
                        <select id="ff4_vir_pass_model" class="text_pole"></select>
                        <button id="ff4_vir_pass_model_refresh" class="menu_button" title="Load this connection's model list again">↻</button>
                        <span id="ff4_vir_pass_model_note" class="ff4-vir-muted"></span>
                    </div>
                    <div class="ff4-vir-mode-row ff4-vir-pass-row">
                        <label for="ff4_vir_pass_thinking" title="How much the model may think before it writes the picture prompts. This is sent with request 2 only; the story request and every preset file stay as they are. Less thinking = a shorter wait."><b>Request 2 thinking</b></label>
                        <select id="ff4_vir_pass_thinking" class="text_pole ff4-vir-pass-short" title="How much the model may think before it writes the picture prompts. This is sent with request 2 only; the story request and every preset file stay as they are. Less thinking = a shorter wait.">
                            <option value="">as the preset</option>
                            <option value="low">low</option>
                            <option value="off">off</option>
                        </select>
                        <button id="ff4_vir_pass_retry" class="menu_button" title="Run request 2 (state update + picture prompts) again for the last reply. Same as /pic-pass.">↻ Pictures for last reply</button>
                    </div>

                    <div class="ff4-vir-mode-row" title="Which image model the preset in use writes pictures for. Manual: it does not follow the chat-completion preset. Krea2 renders the full PIC_LOOK row only; Anima adds PIC_LOOK_SHORT and the PIC_TAG canon tag. Switching re-renders this chat's cards from their stored fields (no AI call); other chats update when opened.">
                        <label for="ff4_vir_profile"><b>Image profile</b></label>
                        <select id="ff4_vir_profile" class="text_pole widthNatural">
                            <option value="krea2">Krea2 (full PIC_LOOK rows)</option>
                            <option value="anima">Anima (adds PIC_LOOK_SHORT + PIC_TAG)</option>
                        </select>
                        <span id="ff4_vir_profile_hint" class="ff4-vir-muted ff4-vir-mode-hint"></span>
                    </div>

                    <div class="ff4-vir-mode-row">
                        <label for="ff4_vir_template_mode"><b>Template mode</b></label>
                        <select id="ff4_vir_template_mode" class="text_pole widthNatural">
                            <option value="Compact">Compact (≤128 tok)</option>
                            <option value="Standard">Standard (≤192 tok)</option>
                            <option value="Detailed">Detailed (≤256 tok)</option>
                        </select>
                        <span class="ff4-vir-muted ff4-vir-mode-hint">Existing entries keep their old format until you click 🔄 on each row.</span>
                    </div>

                    <details class="ff4-vir-advanced">
                        <summary>Per-chat overrides</summary>
                        <label class="ff4-vir-tog" title="Disable FF4 VIR for only this chat. The lorebook stays on disk; parsing, activation, and contract injection are skipped until you re-enable it."><input id="ff4_vir_chat_disabled" type="checkbox"> <span>Disable FF4 VIR in this chat</span></label>
                        <div class="ff4-vir-mode-row">
                            <label for="ff4_vir_chat_template_mode"><b>Chat template override</b></label>
                            <select id="ff4_vir_chat_template_mode" class="text_pole widthNatural">
                                <option value="">Use global template</option>
                                <option value="Compact">Compact (<=128 tok)</option>
                                <option value="Standard">Standard (<=192 tok)</option>
                                <option value="Detailed">Detailed (<=256 tok)</option>
                            </select>
                            <span id="ff4_vir_chat_template_hint" class="ff4-vir-muted ff4-vir-mode-hint">Uses the global template by default.</span>
                        </div>
                    </details>

                    <details class="ff4-vir-advanced">
                        <summary>Advanced</summary>
                        <label class="ff4-vir-tog" title="Show injection diagnostics and copyable debug reports."><input id="ff4_vir_diagnostics" type="checkbox"> <span>Diagnostics panel</span></label>
                        <label class="ff4-vir-tog" title="Store the VIR lorebook reference in chat metadata so it re-activates automatically when you reopen this chat."><input id="ff4_vir_bind_to_chat" type="checkbox"> <span>Bind lorebook to current chat</span></label>
                        <label class="ff4-vir-tog" title="When a chat is deleted, also delete its VIR lorebook so orphaned lorebooks don't pile up."><input id="ff4_vir_cleanup_delete" type="checkbox"> <span>Delete VIR lorebook when chat deleted</span></label>
                        <label class="ff4-vir-tog" title="Verbose console logging + toasts for troubleshooting."><input id="ff4_vir_debug" type="checkbox"> <span>Debug logging</span></label>
                        <div class="ff4-vir-slider-row" title="How many recent chat messages to send to the AI during a 🔄 Refresh. Lower = cheaper, less informed. Higher = more accurate state updates.">
                            <label for="ff4_vir_refresh_turns">Refresh context (chat tail):</label>
                            <input id="ff4_vir_refresh_turns" type="range" min="0" max="50" step="5" value="20">
                            <span id="ff4_vir_refresh_turns_val">20</span>
                            <span class="ff4-vir-muted">msgs</span>
                        </div>
                        <div class="ff4-vir-slider-row" title="Cooldown after a successful 🔄 Refresh before the same character can be refreshed again. Prevents click-spam.">
                            <label for="ff4_vir_refresh_cooldown">Refresh cooldown:</label>
                            <input id="ff4_vir_refresh_cooldown" type="range" min="0" max="120" step="10" value="30">
                            <span id="ff4_vir_refresh_cooldown_val">30</span>
                            <span class="ff4-vir-muted">s</span>
                        </div>
                    </details>

                    <div class="ff4-vir-status">
                        <div><b>World:</b> <span id="ff4_vir_current_world">--</span></div>
                        <div><b>Bound:</b> <span id="ff4_vir_bound">--</span> · <b>Chars:</b> <span id="ff4_vir_char_count">0</span> · <b>Session:</b> <span id="ff4_vir_session_count">0</span></div>
                        <div title="What this extension is putting into the prompt right now, counted with SillyTavern's tokenizer. Cards = constant VIR character entries; keyword-gated cards are listed separately because ST only sends them when their name appears."><b>Injecting now:</b> <span id="ff4_vir_token_estimate">--</span></div>
                        <div title="How well the last reply's pictures pasted the stored identity and wears rows (share of the row's words found in each picture prompt, worst picture per person). Feedback lines go into the [PIC_BLOCK] entry for the next turn."><b>Row drift last reply:</b> <span id="ff4_vir_drift">--</span></div>
                        <div title="Each reply's VIR changes are backed up with the chat. A new swipe or a regenerate takes the old reply's changes back first; swiping back or deleting replies puts the stored rows back too."><b>Reply backups:</b> <span id="ff4_vir_history">--</span></div>
                        <div id="ff4_vir_token_breakdown" class="ff4-vir-muted"></div>
                        <div><b>Last:</b> <span id="ff4_vir_last_sync" class="ff4-vir-muted">No sync yet</span></div>
                    </div>

                    <details class="ff4-vir-chars" open>
                        <summary>Characters <span class="ff4-vir-muted ff4-vir-tier-legend">PIN · ACT · RCL · OFF</span></summary>
                        <div id="ff4_vir_char_list" class="ff4-vir-char-list"><div class="ff4-vir-muted">Loading...</div></div>
                    </details>

                    <details class="ff4-vir-warnings">
                        <summary>Recent warnings (<span id="ff4_vir_warn_count">0</span>)</summary>
                        <div id="ff4_vir_warnings"></div>
                    </details>

                    <details class="ff4-vir-diagnostics">
                        <summary>Diagnostics</summary>
                        <div id="ff4_vir_diagnostics_body" class="ff4-vir-muted">Loading...</div>
                    </details>

                    <div class="ff4-vir-buttons">
                        <button id="ff4_vir_activate" class="menu_button" title="Force re-activate VIR lorebook in ST's Active Worlds list">⚓ Activate</button>
                        <button id="ff4_vir_refresh" class="menu_button">⟳ Refresh UI</button>
                        <button id="ff4_vir_batch_refresh" class="menu_button" title="Re-run AI on EVERY character to update them all to the current template. One generation per character. Confirm before proceeding.">🔄 Refresh all chars</button>
                        <button id="ff4_vir_clean_orphans" class="menu_button" title="Find VIR lorebooks whose chat no longer exists and delete them after a confirmation. The deleted lorebooks are first saved as one JSON bundle under user/files/. The current chat's lorebook and lorebooks with no recorded chat are never touched.">🧹 Clean orphan lorebooks</button>
                        <button id="ff4_vir_remind" class="menu_button" title="Force the next AI generation to be reminded of the VIR contract at maximum priority (depth 1, escalated). Useful when the AI starts skipping vir packets.">🔔 Remind AI</button>
                        <button id="ff4_vir_copy_debug" class="menu_button">Copy Debug</button>
                        <button id="ff4_vir_clear_warn" class="menu_button">Clear</button>
                        <button id="ff4_vir_export" class="menu_button">⬇ Export</button>
                        <label for="ff4_vir_import" class="menu_button">⬆ Import</label>
                        <input id="ff4_vir_import" type="file" accept="application/json" style="display:none">
                        <button id="ff4_vir_reset_settings" class="menu_button" title="Reset all extension settings to their factory defaults (does NOT touch the lorebook).">⚙ Reset settings</button>
                        <button id="ff4_vir_rewind" class="menu_button" title="Take back the VIR changes of the newest backed-up reply (people, clothes, scene). The reply's text stays. /vir-rewind N does the same for message N and keeps the later replies' changes.">↶ Undo last reply's VIR changes</button>
                        <button id="ff4_vir_reset" class="menu_button danger_button">⌫ Reset</button>
                    </div>
                </div>
            </div>
        </div>`);

    const wire = (id, prop, cb) => {
        const el = $(id); if (!el) return;
        el.checked = !!settings()[prop];
        el.addEventListener('change', function () {
            settings()[prop] = Boolean(this.checked);
            saveSettingsDebounced();
            if (cb) cb();
        });
    };
    wire('ff4_vir_enabled', 'enabled', async () => {
        await activateCurrentWorld();
        if (!settings().enabled) clearVirContract();
    });
    wire('ff4_vir_auto_hide', 'autoHideSyncedPackets');
    wire('ff4_vir_smart_tiers', 'smartTiers', async () => { await reapplyTiers(); });
    wire('ff4_vir_contract', 'contractInjection', async () => {
        if (settings().contractInjection) await injectVirContract();
        else clearVirContract();
    });
    wire('ff4_vir_rules_entry', 'rulesEntry', async () => {
        const worldName = currentWorldName();
        if (!worldName) return;
        const data = await ensureWorldLoaded(worldName);
        if (!data) return;
        ensureSchemaEntry(data);
        await saveWorldInfo(worldName, data, true);
        await activateCurrentWorld();
    });
    const modeEl = $('ff4_vir_reply_mode');
    if (modeEl) {
        modeEl.value = replyMode();
        modeEl.addEventListener('change', async function () { await setReplyMode(this.value); });
    }
    $('ff4_vir_pass_profile')?.addEventListener('change', function () {
        const st = settings();
        st.twoPass = { ...(st.twoPass || {}), profileId: String(this.value || '') };
        saveSettingsDebounced();
        updateStatus();
    });
    $('ff4_vir_pass_model')?.addEventListener('change', async function () {
        const st = settings();
        const id = String(st.twoPass?.profileId || '');
        if (!id) return;
        const before = String(st.twoPass?.models?.[id] || '');
        let v = String(this.value || '');
        if (v === PASS_MODEL_TYPE) {
            const typed = await Popup.show.input('Request 2 model', 'Model id, written exactly as the provider writes it. Empty = the model saved in the connection profile.', before);
            v = typed === null || typed === undefined || typed === false ? before : String(typed).trim();
        }
        const models = { ...(st.twoPass?.models || {}) };
        if (v) models[id] = v; else delete models[id];
        st.twoPass = { ...(st.twoPass || {}), models };
        saveSettingsDebounced();
        this.dataset.sig = '';
        updateStatus();
    });
    $('ff4_vir_pass_model')?.addEventListener('focus', () => {
        const id = String(settings().twoPass?.profileId || '');
        const entry = _passModels.get(id);
        if (entry && entry.error && !entry.loading) { _passModels.delete(id); updateStatus(); }
    });
    $('ff4_vir_pass_model_refresh')?.addEventListener('click', () => {
        _passModels.delete(String(settings().twoPass?.profileId || ''));
        updateStatus();
    });
    $('ff4_vir_pass_reroute')?.addEventListener('change', function () {
        const st = settings();
        st.twoPass = { ...(st.twoPass || {}), reroute: !!this.checked };
        saveSettingsDebounced();
        updateStatus();
    });
    const thinkEl = $('ff4_vir_pass_thinking');
    if (thinkEl) {
        thinkEl.value = String(settings().twoPass?.thinking || '');
        thinkEl.addEventListener('change', function () {
            const st = settings();
            st.twoPass = { ...(st.twoPass || {}), thinking: String(this.value || '') };
            saveSettingsDebounced();
        });
    }
    $('ff4_vir_pass_retry')?.addEventListener('click', async () => {
        const r = await picPassRetry();
        if (typeof toastr !== 'undefined') {
            if (r?.ok) toastr.success(`Request 2 done: ${r.placed} picture prompt(s) placed.`, 'FF4 VIR');
            else if (r?.reason && !r.ms) toastr.warning(r.reason, 'FF4 VIR');
        }
    });
    const profileEl = $('ff4_vir_profile');
    if (profileEl) {
        profileEl.value = getProfile();
        profileEl.addEventListener('change', async function () {
            await applyProfile(VIR_PROFILES.includes(this.value) ? this.value : 'krea2');
        });
    }
    const templateModeEl = $('ff4_vir_template_mode');
    if (templateModeEl) {
        templateModeEl.value = settings().templateMode || 'Detailed';
        templateModeEl.addEventListener('change', async function () {
            // Cards that hold enough fields are re-rendered locally into the
            // new template; only a Compact/Standard card moving to a richer
            // template keeps its badge and needs the AI 🔄.
            settings().templateMode = this.value;
            saveSettingsDebounced();
            await rerenderCurrentWorldForTemplate();
            if (settings().contractInjection) await injectVirContract();
            updateStatus();
            renderCharacterList();
        });
    }
    wire('ff4_vir_seed_user', 'seedUserPersona', async () => { if (settings().seedUserPersona) await activateCurrentWorld(); });
    wire('ff4_vir_pic_block', 'picBlockInjection', async () => { await activateCurrentWorld(); });
    wire('ff4_vir_state_once', 'stateOnce');
    wire('ff4_vir_slim_cards', 'slimCards');
    wire('ff4_vir_short_look_krea', 'shortLookKrea');
    wire('ff4_vir_short_name_originals', 'shortNameOriginals');
    wire('ff4_vir_cache_depth', 'cacheDepth');
    wire('ff4_vir_story_clock', 'storyClock', async () => { await activateCurrentWorld(); });
    wire('ff4_vir_diagnostics', 'diagnosticsEnabled', updateStatus);
    wire('ff4_vir_bind_to_chat', 'bindToChat', async () => { await activateCurrentWorld(); });
    wire('ff4_vir_cleanup_delete', 'cleanupOnChatDelete');
    wire('ff4_vir_debug', 'debug');
    $('ff4_vir_chat_disabled')?.addEventListener('change', async function () {
        await setChatOverrides({ ...getChatOverrides(), disabled: Boolean(this.checked) });
        await activateCurrentWorld();
        updateStatus();
    });
    $('ff4_vir_chat_template_mode')?.addEventListener('change', async function () {
        await setChatOverrides({ ...getChatOverrides(), templateMode: this.value || '' });
        await rerenderCurrentWorldForTemplate();
        await activateCurrentWorld();
        updateStatus();
        renderCharacterList();
    });

    $('ff4_vir_activate')?.addEventListener('click', async () => {
        await activateCurrentWorld();
        updateStatus();
        renderCharacterList();
    });
    $('ff4_vir_refresh')?.addEventListener('click', () => { updateStatus(); renderCharacterList(); });
    // v6 P3-15 — Remind AI: forces an escalated VIR contract injection on
    // the NEXT turn by bumping the miss counter, so the priority reminder
    // jumps to its highest urgency level. Useful when the AI starts
    // skipping vir packets in long sessions.
    $('ff4_vir_remind')?.addEventListener('click', async () => {
        const st = settings();
        st.consecutiveMisses = Math.min(5, Math.max(3, (st.consecutiveMisses || 0) + 1));
        saveSettingsDebounced();
        // The lorebook recovery entry is what the preset-driven setup actually
        // sends; injectVirContract only matters with the legacy toggle on.
        await syncRecoveryEntry();
        await injectVirContract();
        if (typeof toastr !== 'undefined') {
            toastr.info('AI will receive an escalated VIR reminder on the next turn.', 'FF4 VIR');
        }
        updateStatus();
    });
    $('ff4_vir_copy_debug')?.addEventListener('click', copyVirDebugReport);
    $('ff4_vir_clear_warn')?.addEventListener('click', () => {
        settings().recentWarnings = [];
        saveSettingsDebounced();
        updateStatus();
    });
    $('ff4_vir_export')?.addEventListener('click', exportCurrentVir);
    $('ff4_vir_import')?.addEventListener('change', function () { importVirFile(this.files?.[0]); this.value = ''; });
    $('ff4_vir_reset')?.addEventListener('click', resetCurrentChatVir);
    $('ff4_vir_rewind')?.addEventListener('click', async () => {
        const r = await withVirLock(() => virRewind()).catch(e => ({ ok: false, reason: e?.message || String(e) }));
        if (typeof toastr !== 'undefined') {
            if (r.ok) toastr.success(`VIR is back to the state before message ${r.id}.`, 'FF4 VIR');
            else toastr.warning(r.reason, 'FF4 VIR');
        }
    });

    // v6.1 — Batch refresh button
    $('ff4_vir_batch_refresh')?.addEventListener('click', () => batchRefreshAllCharacters());

    // v6.6 — Orphan lorebook cleanup (scan, confirm, back up, delete)
    $('ff4_vir_clean_orphans')?.addEventListener('click', async function () {
        if (this.disabled) return;
        this.disabled = true;
        const label = this.textContent;
        this.textContent = '🧹 Scanning chats…';
        try {
            await cleanOrphanVirWorlds();
        } catch (err) {
            error('orphan cleanup failed:', err);
            if (typeof toastr !== 'undefined') toastr.error(`Orphan cleanup failed: ${err?.message || err}`, 'FF4 VIR');
        } finally {
            this.disabled = false;
            this.textContent = label;
            updateStatus();
        }
    });

    // v6.1 — Reset settings to defaults (does NOT touch lorebook)
    $('ff4_vir_reset_settings')?.addEventListener('click', () => {
        if (!confirm('Reset all extension settings to defaults? Your lorebook entries are untouched. This only affects toggles, sliders, and the template choice.')) return;
        const st = extension_settings[EXT];
        // Preserve per-world bindings + pinned + recall data — only reset prefs.
        const keep = {
            worldChatMap: st.worldChatMap,
            pinnedCharacters: st.pinnedCharacters,
            recallCharacters: st.recallCharacters,
        };
        extension_settings[EXT] = Object.assign({}, defaultSettings, keep);
        saveSettingsDebounced();
        renderSettings();
        // renderSettings() returns early while the panel exists; refresh the controls here.
        const tplEl = $('ff4_vir_template_mode'); if (tplEl) tplEl.value = settings().templateMode || 'Detailed';
        updateStatus();
        if (typeof toastr !== 'undefined') toastr.success('Settings reset to defaults.', 'FF4 VIR');
    });

    // v6.1 — Refresh-context slider
    const turnsSlider = $('ff4_vir_refresh_turns');
    const turnsLabel = $('ff4_vir_refresh_turns_val');
    if (turnsSlider) {
        turnsSlider.value = String(settings().refreshContextTurns ?? 20);
        if (turnsLabel) turnsLabel.textContent = turnsSlider.value;
        turnsSlider.addEventListener('input', function () {
            settings().refreshContextTurns = parseInt(this.value) || 20;
            if (turnsLabel) turnsLabel.textContent = this.value;
            saveSettingsDebounced();
        });
    }

    // v6.1 — Refresh-cooldown slider
    const cooldownSlider = $('ff4_vir_refresh_cooldown');
    const cooldownLabel = $('ff4_vir_refresh_cooldown_val');
    if (cooldownSlider) {
        cooldownSlider.value = String(Math.round((settings().refreshDebounceMs ?? 30000) / 1000));
        if (cooldownLabel) cooldownLabel.textContent = cooldownSlider.value;
        cooldownSlider.addEventListener('input', function () {
            settings().refreshDebounceMs = (parseInt(this.value) || 30) * 1000;
            if (cooldownLabel) cooldownLabel.textContent = this.value;
            saveSettingsDebounced();
        });
    }

    updateStatus();
}

/** Model lists of the connections request 2 can be sent to: profile id -> { list, loading, error }. Page memory only. */
const _passModels = new Map();
const PASS_MODEL_TYPE = '__type__';
/** Loads the model list of the connection profile request 2 is sent to (the provider's own list, no generation). */
function passModelsLoad(profileId) {
    if (!profileId) return;
    const entry = { list: [], loading: true, error: '' };
    _passModels.set(profileId, entry);
    (async () => {
        try {
            const t = picPass.target();
            const body = { chat_completion_source: t.source };
            for (const k of ['secret_id', 'custom_url', 'vertexai_region', 'zai_endpoint', 'siliconflow_endpoint', 'minimax_endpoint', 'pollinations_endpoint']) if (t.extra?.[k]) body[k] = t.extra[k];
            const res = await fetch('/api/backends/chat-completions/status', { method: 'POST', headers: getRequestHeaders(), body: JSON.stringify(body) });
            const data = await res.json().catch(() => null);
            const raw = Array.isArray(data?.data) ? data.data : Array.isArray(data?.data?.data) ? data.data.data : [];
            const ids = [...new Set(raw.map(m => String(m?.id || m?.name || '')).filter(Boolean))];
            // free models first (the ":free" ids), then by name
            ids.sort((a, b) => (Number(/:free$/.test(b)) - Number(/:free$/.test(a))) || a.localeCompare(b));
            entry.list = ids;
            if (!ids.length) entry.error = data?.error ? 'the provider refused the request' : 'the provider returned no models';
        } catch (e) {
            entry.error = String(e?.message || e).slice(0, 80);
        } finally {
            entry.loading = false;
            if (_passModels.get(profileId) === entry) updateStatus();
        }
    })();
}
async function updateStatus() {
    const worldName = currentWorldName();
    const chatOverrides = getChatOverrides();
    const setEl = (id, value) => { const el = $(id); if (el) el.textContent = value; };
    setEl('ff4_vir_current_world', worldName || 'No active chat');
    setEl('ff4_vir_last_sync', settings().lastSyncStatus || 'No sync yet');
    setEl('ff4_vir_session_count', String(sessionPacketCount));
    setEl('ff4_vir_drift', describePicDrift(worldName));
    const hist = virHistory();
    setEl('ff4_vir_history', !historyOn() ? 'off' : hist?.snaps?.length ? `${hist.snaps.length} replies (messages ${Math.min(...hist.snaps.map(s => s.id))}-${Math.max(...hist.snaps.map(s => s.id))})` : 'none yet (start with the next reply)');
    const chatDisabledEl = $('ff4_vir_chat_disabled');
    if (chatDisabledEl) chatDisabledEl.checked = chatOverrides.disabled;
    const chatTemplateEl = $('ff4_vir_chat_template_mode');
    if (chatTemplateEl) chatTemplateEl.value = chatOverrides.templateMode || '';
    const chatTemplateHintEl = $('ff4_vir_chat_template_hint');
    if (chatTemplateHintEl) {
        const templateText = chatOverrides.templateMode
            ? `This chat overrides the global template (${settings().templateMode || 'Detailed'}) with ${chatOverrides.templateMode}.`
            : `Using global template: ${settings().templateMode || 'Detailed'}.`;
        const bindText = settings().bindToChat && chatOverrides.mergeIntoChatLore
            ? ' FF4 VIR is merged into the existing chat lorebook for this chat.'
            : settings().bindToChat ? ' FF4 VIR is using its own chat-lore slot for this chat.' : ' FF4 VIR is using global lorebook activation.';
        chatTemplateHintEl.textContent = `${templateText}${bindText}`;
    }

    const bound = chat_metadata?.[WI_METADATA_KEY] === worldName;
    const boundEl = $('ff4_vir_bound');
    if (boundEl) {
        boundEl.textContent = bound ? 'YES' : 'NO';
        boundEl.style.color = bound ? 'var(--success, #6f6)' : 'var(--warning, #d7a900)';
    }

    // Image profile control + hint (the select is refreshed here because
    // renderSettings() returns early once the panel exists).
    const profile = getProfile();
    // 6.13.0 Reply mode control, hint and the request-2 profile list.
    const modeSel = $('ff4_vir_reply_mode');
    if (modeSel && modeSel.value !== replyMode()) modeSel.value = replyMode();
    const modeHint = $('ff4_vir_reply_mode_hint');
    if (modeHint) {
        const pair = twoPassPair();
        const lastPass = picPass.last();
        let text = '';
        if (replyMode() === 'one') text = 'story, pictures and VIR packet in one reply';
        else if (picPassPending()) text = 'request 2 is writing the picture prompts…';
        else if (pair) {
            text = `story preset "${pair.two}", picture rules "${pair.pic}"`;
            if (lastPass) {
                const u = lastPass.usage || {};
                const think = Number(u.completion_tokens_details?.reasoning_tokens ?? u.reasoning_tokens) || 0;
                const tok = (u.prompt_tokens || u.completion_tokens) ? `, ${u.prompt_tokens || '?'} in / ${u.completion_tokens || '?'} out${think ? ` (${think} thinking)` : ''}` : '';
                text += lastPass.ok ? ` · last request 2: ${lastPass.placed} picture(s), ${(lastPass.ms / 1000).toFixed(1)} s${tok}` : ` · last request 2 failed: ${lastPass.reason}`;
            }
        } else if (isToolCard()) text = 'picture-tool card: runs as one request';
        else text = `no pair for the preset "${activePresetName()}": it runs as one request`;
        modeHint.textContent = text;
    }
    const passSel = $('ff4_vir_pass_profile');
    if (passSel) {
        const cm = getContext()?.extensionSettings?.connectionManager;
        const tp = settings().twoPass || {};
        const want = String(tp.profileId || '');
        const reroute = tp.reroute === true || (tp.reroute === undefined && !!want);
        const missing = !!want && !(cm?.profiles || []).some(p => p.id === want);
        const sig = JSON.stringify([(cm?.profiles || []).map(p => [p.id, p.name, p.model]), want, reroute]);
        if (passSel.dataset.sig !== sig) {
            passSel.dataset.sig = sig;
            passSel.innerHTML = '';
            const add = (value, label) => { const o = document.createElement('option'); o.value = value; o.textContent = label; passSel.appendChild(o); };
            add('', reroute ? 'choose a connection profile…' : 'same as the story');
            if (missing) add(want, 'this profile was deleted');
            for (const p of (cm?.profiles || [])) add(p.id, `${p.name} (${p.model || p.api || ''})`);
            passSel.value = reroute ? want : '';
            passSel.disabled = !reroute;
            const box = $('ff4_vir_pass_reroute');
            if (box) box.checked = reroute;
        }
        // The model picker of the chosen connection (shown only when request 2 is sent elsewhere).
        const modelRow = $('ff4_vir_pass_model_row'), modelSel = $('ff4_vir_pass_model');
        const prof = (cm?.profiles || []).find(p => p.id === want);
        if (modelRow && modelSel) {
            const show = reroute && !!prof;
            modelRow.style.display = show ? 'flex' : 'none';
            if (show) {
                if (!_passModels.has(want)) passModelsLoad(want);
                const entry = _passModels.get(want) || {};
                const chosen = String(tp.models?.[want] || '');
                const list = entry.list || [];
                const msig = JSON.stringify([want, prof.model, chosen, list.length, !!entry.loading, entry.error || '']);
                if (modelSel.dataset.sig !== msig) {
                    modelSel.dataset.sig = msig;
                    modelSel.innerHTML = '';
                    const add = (value, label) => { const o = document.createElement('option'); o.value = value; o.textContent = label; modelSel.appendChild(o); };
                    add('', `the profile's model (${prof.model || 'none saved'})`);
                    if (chosen && !list.includes(chosen)) add(chosen, chosen);
                    for (const id of list) add(id, id);
                    add(PASS_MODEL_TYPE, 'type a model id…');
                    modelSel.value = chosen;
                    const note = $('ff4_vir_pass_model_note');
                    if (note) note.textContent = entry.loading ? 'loading the model list…' : entry.error ? `no model list (${entry.error}); type the id` : `${list.length} models`;
                }
            }
        }
    }
    const profileSel = $('ff4_vir_profile');
    if (profileSel && profileSel.value !== profile) profileSel.value = profile;
    const profileHint = $('ff4_vir_profile_hint');
    if (profileHint) {
        let presetName = '';
        try { presetName = String(getContext()?.chatCompletionSettings?.preset_settings_openai || ''); } catch { /* ignore */ }
        const notes = [];
        if (presetName) {
            notes.push(`Active preset: ${presetName}.`);
            const other = profile === 'anima' ? 'krea' : 'anima';
            if (new RegExp(other, 'i').test(presetName) && !new RegExp(profile === 'anima' ? 'anima' : 'krea', 'i').test(presetName)) {
                notes.push(`Preset name looks like ${profileLabel(other === 'krea' ? 'krea2' : 'anima')}; profile is ${profileLabel(profile)}.`);
            }
        }
        const imgProfile = typeof window.stImageAutoGenGetProfile === 'function' ? window.stImageAutoGenGetProfile() : '';
        if (imgProfile && imgProfile !== profile) notes.push(`Image Auto Generation is set to ${profileLabel(imgProfile)}.`);
        profileHint.textContent = notes.join(' ');
        profileHint.style.color = notes.length > 1 ? 'var(--warning, #d7a900)' : '';
    }

    // What VIR is injecting now. ST sends every enabled constant entry each
    // turn; keyword-gated cards only when their name appears, so they are
    // listed but not added to the total.
    let chars = 0;
    const parts = { cards: '', scene: '', rules: '', recovery: '', picblock: '', other: '' };
    let constantCards = 0, gatedCards = 0;
    if (worldName) {
        try {
            const data = await loadWorldInfo(worldName);
            if (data) {
                chars = characterCount(data);
                for (const e of Object.values(getEntries(data))) {
                    if (!e || e.disable) continue;
                    const comment = String(e.comment || '');
                    const isCard = /^VIR:\s/.test(comment);
                    if (isCard && !e.constant) { gatedCards++; continue; }
                    if (!e.constant) continue;
                    const text = `${e.content || ''}\n`;
                    if (isCard) { parts.cards += text; constantCards++; }
                    else if (comment === SCENE_ENTRY_COMMENT) parts.scene += text;
                    else if (comment === RULES_ENTRY_COMMENT) parts.rules += text;
                    else if (comment === RECOVERY_ENTRY_COMMENT) parts.recovery += text;
                    else if (comment === PICBLOCK_ENTRY_COMMENT) parts.picblock += text;
                    else parts.other += text;
                }
            }
        } catch { /* ignore */ }
    }
    if (settings().contractInjection && !isVirDisabledForChat()) {
        const mode = resolveTemplateMode(getEffectiveTemplate());
        parts.other += `${VIR_CONTRACT}\n\n${buildVirBudgetBlock()}\n\n${buildTemplateModeBlock(mode)}\n${buildPriorityReminder()}\n`;
    }
    setEl('ff4_vir_char_count', String(chars));
    const tokenEl = $('ff4_vir_token_estimate');
    const breakdownEl = $('ff4_vir_token_breakdown');
    if (tokenEl) {
        const count = async text => {
            if (!text) return 0;
            try { return await getTokenCountAsync(text); } catch { return estimateTokens(text); }
        };
        const counts = {};
        for (const key of Object.keys(parts)) counts[key] = await count(parts[key]);
        const total = Object.values(counts).reduce((a, b) => a + b, 0);
        tokenEl.textContent = `${total.toLocaleString()} tok (${profileLabel(profile)} profile)`;
        tokenEl.style.color = total > 3000 ? 'var(--warning, #d7a900)' : 'var(--success, #6f6)';
        if (breakdownEl) {
            const bits = [
                `cards ${counts.cards.toLocaleString()} (${constantCards} constant${gatedCards ? `, ${gatedCards} keyword-gated not counted` : ''})`,
                counts.scene ? `scene ${counts.scene.toLocaleString()}` : '',
                counts.rules ? `rules ${counts.rules.toLocaleString()}` : '',
                counts.recovery ? `recovery ${counts.recovery.toLocaleString()}` : '',
                counts.picblock ? `pic block ${counts.picblock.toLocaleString()}` : '',
                counts.other ? `contract/other ${counts.other.toLocaleString()}` : '',
            ].filter(Boolean);
            breakdownEl.textContent = bits.join(' + ');
        }
    }

    // Warnings — limited to 5 most recent for cleaner display
    const warnEl = $('ff4_vir_warnings');
    const warnCountEl = $('ff4_vir_warn_count');
    const ws = settings().recentWarnings || [];
    if (warnCountEl) warnCountEl.textContent = String(ws.length);
    if (warnEl) {
        warnEl.innerHTML = ws.length
            ? ws.slice(0, 5).map(w => `<div class="ff4-vir-warning">${escapeHtml(w)}</div>`).join('')
            : '<div class="ff4-vir-muted">No recent warnings.</div>';
    }

    const diagEl = $('ff4_vir_diagnostics_body');
    if (diagEl) {
        if (!settings().diagnosticsEnabled) {
            diagEl.innerHTML = '<div class="ff4-vir-muted">Diagnostics disabled.</div>';
        } else {
            const snap = await buildDiagnosticsSnapshot();
            const rows = snap.characters.map(c =>
                `<details class="ff4-vir-diag-card"><summary><b>[${escapeHtml(c.tier)}]</b> ${escapeHtml(c.name)} — ${escapeHtml(c.reason)} · ${escapeHtml(String(c.tokens))} tok · ${escapeHtml(c.shape)} · depth ${escapeHtml(c.depth ?? '--')} · order ${escapeHtml(c.order ?? '--')}</summary><pre>${escapeHtml(c.content)}</pre></details>`
            ).join('') || '<div>No character entries yet.</div>';
            diagEl.innerHTML = `
                <div><b>Mode:</b> ${escapeHtml(snap.templateMode)}${snap.chatTemplateOverride ? ` · <b>Chat override:</b> ${escapeHtml(snap.chatTemplateOverride)}` : ''} · <b>Profile:</b> ${escapeHtml(profileLabel(snap.profile))} · <b>Disabled:</b> ${escapeHtml(String(snap.chatDisabled))} · <b>Depths:</b> contract ${VIR_CONTRACT_DEPTH}, priority ${VIR_PRIORITY_DEPTH}</div>
                <div><b>Misses:</b> streak ${escapeHtml(snap.missStreak)}, total ${escapeHtml(snap.totalMisses)} · <b>Constant card tokens:</b> ${escapeHtml(String(snap.tokenEstimate))} (ST tokenizer)</div>
                <div><b>Injection model:</b> SillyTavern injects the lorebook. Pinned and on-scene cards are constant (every turn); recall and offscreen cards are keyword-gated. Expand a row to see the card text that is sent.</div>
                <div class="ff4-vir-diag-list">${rows}</div>`;
        }
    }

    await renderCharacterList();
}

// v6 P3-14 — VIR completeness % per character.
// Counts populated identity fields against the full schema, weights heavier
// for the load-bearing anchors (species/hair/eyes/skin/outfit). Used as a
// quick "is this entry well-populated or sparse" gauge in the UI.
const VIR_COMPLETENESS_FIELDS = [
    { k: 'species', w: 2 }, { k: 'age_appearance', w: 1 }, { k: 'height', w: 1 },
    { k: 'build', w: 1 }, { k: 'body_material', w: 0.5 }, { k: 'hair', w: 2 },
    { k: 'eyes', w: 2 }, { k: 'face_features', w: 1 }, { k: 'brow_lash', w: 0.5 },
    { k: 'lips_teeth', w: 0.5 }, { k: 'skin_fur_scales', w: 2 }, { k: 'body', w: 1 },
    { k: 'hands_feet', w: 0.5 }, { k: 'non_human', w: 1 }, { k: 'marks', w: 1 },
    { k: 'outfit', w: 2 }, { k: 'pose', w: 1 }, { k: 'expression', w: 1 },
    { k: 'location_context', w: 1 },
];
function virCompleteness(vir) {
    if (!vir || typeof vir !== 'object') return 0;
    let earned = 0, total = 0;
    for (const { k, w } of VIR_COMPLETENESS_FIELDS) {
        total += w;
        let v = vir[k];
        if (k === 'skin_fur_scales') v = v || vir.skin || vir.fur || vir.scales;
        if (k === 'outfit') {
            if (Array.isArray(v) ? v.length : (typeof v === 'string' && v.trim().length)) earned += w;
        } else if (typeof v === 'string' && v.trim().length) {
            earned += w;
        } else if (v && typeof v === 'object' && Object.keys(v).length) {
            earned += w;
        }
    }
    return total === 0 ? 0 : Math.round((earned / total) * 100);
}

// v6 §4.7 — detect when an existing entry's render shape doesn't match the
// active template. If `[LOCKED VISUAL CARD: ...]` appears but the template
// is Compact (which uses `[VIR: ...]`), the entry is "out of date" — the
// user can click 🔄 to bring it into the current template.
function entryRenderShape(content) {
    const s = String(content || '');
    if (s.includes('[LOCKED VISUAL CARD:')) return 'Detailed';
    if (/\[VIR:\s+[^\]]+\][\s\S]*Identity:/.test(s)) return 'Standard';
    if (/\[VIR:\s+[^\]]+\]/.test(s)) return 'Compact';
    return 'Unknown';
}
function entryMatchesActiveTemplate(content, activeTemplate) {
    const shape = entryRenderShape(content);
    if (shape === 'Unknown') return true; // can't tell — don't badge
    return shape === activeTemplate;
}

async function renderCharacterList() {
    const container = $('ff4_vir_char_list');
    if (!container) return;
    const worldName = currentWorldName();
    if (!worldName) {
        container.innerHTML = '<div class="ff4-vir-muted">No active chat.</div>';
        return;
    }
    let data; try { data = await loadWorldInfo(worldName); } catch { data = null; }
    if (!data) {
        container.innerHTML = '<div class="ff4-vir-muted">Could not load lorebook.</div>';
        return;
    }
    const chars = characterEntries(data);
    if (!chars.length) {
        container.innerHTML = '<div class="ff4-vir-muted">No characters yet. AI will populate as it emits <code>```vir</code> packets.</div>';
        return;
    }
    const st = settings();
    // v6 P2-9 — pinnedCharacters normalized to Set when read; persisted as
    // array (JSON-stable). Single canonical surface so add/remove paths
    // can't accidentally mix array/Set semantics.
    const pinned = getPinnedSet(worldName);
    const recall = recallOf(worldName);
    const activeTemplate = resolveTemplateMode(getEffectiveTemplate()).label;
    const rows = [];
    for (const [, entry] of chars) {
        const name = characterEntryName(entry);
        if (!name) continue;
        const tierInfo = getCharacterTierInfo(entry, name, pinned, recall);
        const tier = tierInfo.tier;
        const tierColor = tierInfo.color;
        const vir = entryVir(entry);
        const color = vir?.voice_lock?.dialogue_color || '';
        const pct = virCompleteness(vir);
        // Hue gradient: red (low) → yellow (~50%) → green (high).
        const pctColor = pct >= 70 ? '#6f6' : pct >= 40 ? '#d7a900' : '#d97070';
        const matches = entryMatchesActiveTemplate(entry.content || '', activeTemplate);
        const localOk = !matches && canRerenderLocally(entry.content || '', activeTemplate);
        const mismatchBadge = matches ? '' :
            `<span class="ff4-vir-mismatch-badge" title="${localOk
                ? `Stored in a different template than ${activeTemplate}. Click ↻ to re-render it from the stored fields (no AI call).`
                : `Stored card has fewer fields than ${activeTemplate}; the AI 🔄 refresh is needed to fill it.`}">↻ ${activeTemplate}?</span>`;
        // v6.1 — token telemetry: show the actual rendered entry size in the
        // completeness chip tooltip. Helps users gauge how close to the
        // template's cap each entry is sitting.
        const entryTokens = estimateTokens(entry.content || '');
        const tokenInfo = `${entryTokens} tok in lorebook (current shape: ${entryRenderShape(entry.content || '')})`;
        // v6.1 — disable refresh button while cooldown is active, show remaining time.
        const locked = refreshIsLocked(name);
        const lockedSecs = locked ? refreshSecondsRemaining(name) : 0;
        const refreshTitle = locked
            ? `Cooldown: wait ${lockedSecs}s before refreshing again.`
            : `Re-run AI to refresh this character in the current template (${activeTemplate}).`;
        // v6.1 — character row gets data-entry-preview for the hover tooltip.
        // Stored URI-encoded so the HTML attribute can't be broken by quotes.
        const preview = (entry.content || '').slice(0, 1500);
        const previewAttr = encodeURIComponent(preview);
        rows.push(`<div class="ff4-vir-char-row">
            <span class="ff4-vir-preview-trigger" data-entry-preview="${previewAttr}">
                <span class="ff4-vir-char-tier" style="color:${tierColor}">[${tier}]</span>
                <span class="ff4-vir-char-name">${escapeHtml(name)}</span>
                <span class="ff4-vir-char-completeness" style="color:${pctColor}" title="VIR completeness ${pct}% — fraction of identity fields populated, weighted by importance.\n${tokenInfo}">${pct}%</span>
                ${mismatchBadge}
                ${color ? `<span style="color:${color};font-weight:600" title="Dialogue colour: ${color}">●</span>` : ''}
            </span>
            <button class="ff4-vir-pin-btn ff4-vir-row-btn menu_button" data-name="${escapeHtml(name)}" data-action="${pinned.has(name) ? 'park' : 'pin'}" title="${pinned.has(name) ? 'Unpin: back to the scene-driven tier' : 'Pin: always send this card'}">${pinned.has(name) ? 'Unpin' : 'Pin'}</button>
            <button class="ff4-vir-row-btn ff4-vir-row-mini menu_button" data-name="${escapeHtml(name)}" data-action="recall" title="Recall: keep this card near the active ones for ${settings().recallTurnsDefault || 8} turns (keyword-gated)"><span class="fa-solid fa-clock-rotate-left"></span></button>
            <button class="ff4-vir-row-btn ff4-vir-row-mini menu_button" data-name="${escapeHtml(name)}" data-action="unlock" title="Unlock: let the next packet or 🔄 refresh change this character's locked identity (face, hair, body)"><span class="fa-solid fa-lock-open"></span></button>
            <button class="ff4-vir-row-btn ff4-vir-row-mini menu_button" data-name="${escapeHtml(name)}" data-action="rerender" title="Re-render this card from its stored fields in the current template (no AI call)"><span class="fa-solid fa-arrows-rotate"></span></button>
            <button class="ff4-vir-refresh-btn menu_button" data-name="${escapeHtml(name)}" title="${escapeHtml(refreshTitle)}" ${locked ? 'disabled' : ''}><span class="fa-solid fa-rotate-right"></span></button>
            <button class="ff4-vir-row-btn ff4-vir-row-mini ff4-vir-row-danger menu_button" data-name="${escapeHtml(name)}" data-action="delete" title="Delete this character's card, pin and recall records"><span class="fa-solid fa-xmark"></span></button>
        </div>`);
    }
    container.innerHTML = rows.join('');

    // v6.1 — hover tooltip showing the full rendered entry content.
    // Attached once; reuses a single popover element.
    let _previewPopover = document.getElementById('ff4_vir_preview_popover');
    if (!_previewPopover) {
        _previewPopover = document.createElement('div');
        _previewPopover.id = 'ff4_vir_preview_popover';
        _previewPopover.className = 'ff4-vir-preview-popover';
        document.body.appendChild(_previewPopover);
    }
    container.querySelectorAll('.ff4-vir-preview-trigger[data-entry-preview]').forEach(trigger => {
        trigger.addEventListener('mouseenter', () => {
            const text = decodeURIComponent(trigger.getAttribute('data-entry-preview') || '');
            if (!text) return;
            _previewPopover.textContent = text;
            _previewPopover.style.display = 'block';
            // Position to the right of the row (or below if no room).
            const rect = trigger.getBoundingClientRect();
            const popW = Math.min(420, window.innerWidth - 40);
            _previewPopover.style.maxWidth = popW + 'px';
            const left = Math.min(rect.right + 12, window.innerWidth - popW - 10);
            _previewPopover.style.left = Math.max(10, left) + 'px';
            _previewPopover.style.top = (rect.top + window.scrollY) + 'px';
        });
        trigger.addEventListener('mouseleave', () => {
            _previewPopover.style.display = 'none';
        });
    });
    container.querySelectorAll('.ff4-vir-row-btn').forEach(btn => {
        btn.addEventListener('click', async () => {
            const name = btn.getAttribute('data-name');
            const action = btn.getAttribute('data-action');
            if (!name || !action || btn.disabled) return;
            btn.disabled = true;
            try {
                await runRowAction(action, name);
            } catch (err) {
                error(`row action ${action} failed:`, err);
                if (typeof toastr !== 'undefined') toastr.error(`${action} failed: ${err?.message || err}`, 'FF4 VIR');
            } finally {
                btn.disabled = false;
                await updateStatus();
            }
        });
    });
    // v6 P3-13b — Refresh button: one-off generation that re-emits this
    // character only in the currently-selected template.
    container.querySelectorAll('.ff4-vir-refresh-btn').forEach(btn => {
        btn.addEventListener('click', async () => {
            const name = btn.getAttribute('data-name');
            if (!name || btn.classList.contains('ff4-vir-busy')) return;
            btn.classList.add('ff4-vir-busy');
            btn.innerHTML = '<span class="fa-solid fa-spinner fa-spin"></span>';
            btn.disabled = true;
            try {
                await refreshCharacterViaAI(name);
            } catch (err) {
                error('Refresh failed:', err);
                if (typeof toastr !== 'undefined') {
                    toastr.error(`Refresh failed: ${err?.message || err}`, 'FF4 VIR');
                }
            } finally {
                btn.classList.remove('ff4-vir-busy');
                await updateStatus();
            }
        });
    });
}

// ============================================================================
// v6 P3-13b — Manual VIR Refresh Flow
// ============================================================================
// Triggered by the 🔄 button next to each character row in the settings panel.
// Sends a one-off, non-streaming generation request that asks the AI to
// re-emit this one character's VIR sheet in the currently-selected template,
// preserving established identity facts and incorporating any visible changes
// from recent chat history. Only that one character's entry is touched.
const REFRESH_DEFAULT_CONTEXT_TURNS = 20;
// v6.1 — per-character debounce so click-spam doesn't burn tokens.
// Map: characterName (lowercase) → unix-ms of last successful refresh.
const _refreshLastSuccess = new Map();
let _batchRefreshActive = false;
function refreshIsLocked(name) {
    const cooldownMs = settings().refreshDebounceMs || 30000;
    const last = _refreshLastSuccess.get(String(name || '').toLowerCase());
    if (!last) return false;
    return (Date.now() - last) < cooldownMs;
}
function refreshSecondsRemaining(name) {
    const cooldownMs = settings().refreshDebounceMs || 30000;
    const last = _refreshLastSuccess.get(String(name || '').toLowerCase());
    if (!last) return 0;
    return Math.max(0, Math.ceil((cooldownMs - (Date.now() - last)) / 1000));
}

// v6.1 — read chat tail size from settings; clamp to sane bounds.
function getRefreshContextTurns() {
    const n = parseInt(settings().refreshContextTurns);
    if (Number.isFinite(n) && n >= 0 && n <= 80) return n;
    return REFRESH_DEFAULT_CONTEXT_TURNS;
}
function buildChatTailForRefresh() {
    try {
        const ctx = getContext();
        const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
        const n = getRefreshContextTurns();
        if (n <= 0 || !chat.length) return '';
        const slice = chat.slice(-n);
        return slice.map((m) => {
            if (!m) return '';
            const who = m.is_user ? '[USER]' : m.is_system ? '[SYS]' : `[${m.name || 'AI'}]`;
            return `${who} ${String(m.mes || '').replace(/\s+/g, ' ').slice(0, 800)}`;
        }).filter(Boolean).join('\n');
    } catch (e) {
        warn('buildChatTailForRefresh failed', e?.message);
        return '';
    }
}
function buildRefreshContract(name, templateMode, existingContent) {
    const mode = resolveTemplateMode(templateMode);
    const tail = buildChatTailForRefresh();
    return [
        `You are refreshing the Visual Identity Registry (VIR) sheet for ONE character.`,
        '',
        `TARGET CHARACTER: ${name}`,
        `TARGET TEMPLATE: ${mode.label}`,
        `HARD BUDGET: ≤${mode.budgetTokens} tokens for this character's block.`,
        '',
        'INSTRUCTIONS:',
        `1. Preserve every established stable identity fact from the EXISTING VIR below.`,
        `   Stable identity = species, age, height, build, hair, eyes, skin, face,`,
        `   marks, non-human features, body, anatomy.`,
        `2. Update mutable state (outfit, accessories, holding, pose, expression,`,
        `   condition, location_context, hair_state) ONLY from the RECENT CHAT block below.`,
        `   Do not infer changes from any other hidden scene/context source.`,
        `3. Emit ONE \`\`\`vir code-fence containing EXACTLY this structure for ${name}:`,
        `   [ACTIVE VIR: ${name}]`,
        `   Canonical name+source for image prompts: ...`,
        `   [LOCKED VISUAL CARD: ${name}]`,
        `   ...field lines...`,
        `   [/LOCKED VISUAL CARD]`,
        `   [/ACTIVE VIR]`,
        `   Do not include JSON, other characters, scene metadata, recall, or commentary.`,
        `   The fence is the only output.`,
        `4. This is structured refresh data only. The extension will re-render it into the TARGET TEMPLATE (${mode.label}) after parsing.`,
        `5. Stay inside the ${mode.budgetTokens}-token budget.`,
        '',
        `EXISTING VIR SHEET FOR ${name}:`,
        existingContent || '(no existing entry — create from chat context)',
        '',
        tail ? `RECENT CHAT (last ${getRefreshContextTurns()} messages):` : '',
        tail,
    ].filter(Boolean).join('\n');
}

async function refreshCharacterViaAI(name, opts = {}) {
    if (!name) throw new Error('character name required');
    // v6.1 — debounce check; opts.bypassDebounce lets batch refresh skip it.
    if (!opts.bypassDebounce && refreshIsLocked(name)) {
        const secs = refreshSecondsRemaining(name);
        throw new Error(`${name} was just refreshed (cooldown ${secs}s)`);
    }
    const worldName = currentWorldName();
    if (!worldName) throw new Error('no active chat');
    const ctx = getContext();
    if (!ctx) throw new Error('no SillyTavern context');

    // Locate generation function — ST exposes generateRaw() on the context object.
    // Older builds may attach it as window.generateRaw; fall back if needed.
    const generateRaw = ctx.generateRaw || (typeof window !== 'undefined' && window.generateRaw);
    if (typeof generateRaw !== 'function') {
        throw new Error('generateRaw() unavailable in this SillyTavern build');
    }

    const data = await loadWorldInfo(worldName);
    if (!data) throw new Error('could not load lorebook');
    const existing = findCharacterEntry(data, name);
    const existingContent = existing?.content || '';

    const templateMode = getEffectiveTemplate();
    const systemPrompt = buildRefreshContract(name, templateMode, existingContent);
    const userPrompt = `Refresh VIR for ${name}.`;

    log(`Refresh: requesting one-off generation for ${name} in ${templateMode}`);
    if (typeof toastr !== 'undefined') {
        toastr.info(`Refreshing ${name}…`, 'FF4 VIR', { timeOut: 2000 });
    }

    // ST's generateRaw signature varies across versions. Try the modern object
    // form first, fall back to positional. Both return a string (the AI reply).
    let reply;
    try {
        reply = await generateRaw({
            prompt: userPrompt,
            systemPrompt,
            quietToLoud: false,
            noContext: true,   // refresh must use only the explicit RECENT CHAT tail in systemPrompt
        });
    } catch (e1) {
        try {
            reply = await generateRaw(userPrompt, null, false, true, systemPrompt);
        } catch (e2) {
            throw new Error(`generateRaw failed: ${e1?.message || e1}`);
        }
    }
    if (!reply || typeof reply !== 'string') throw new Error('empty AI response');

    // Extract vir fence + parse. Reuse the same regex the main flow uses.
    let virBlockMatch = reply.match(/```vir\b\s*\n?([\s\S]*?)\n?```/i);
    if (!virBlockMatch) virBlockMatch = reply.match(/<vir_sync\b[^>]*>([\s\S]*?)<\/vir_sync>/i);
    if (!virBlockMatch) throw new Error('AI returned no vir block');
    const expectedName = canonicalizeName(name).canonical;
    const blockText = virBlockMatch[1].trim();
    let newVir = null;
    let returnedName = expectedName;
    try {
        const parsed = parsePacket(blockText);
        if (!parsed) throw new Error('vir packet parsed but empty');

        // Find this character's entry inside the packet.
        let charPayload = null;
        if (Array.isArray(parsed.characters)) {
            charPayload = parsed.characters.find(c => {
                if (!c?.name) return false;
                return canonicalizeName(c.name).canonical === expectedName;
            });
        }
        if (!charPayload && parsed.new_characters) {
            for (const [k, v] of Object.entries(parsed.new_characters)) {
                if (canonicalizeName(k).canonical === expectedName) {
                    charPayload = { name: k, ...v };
                    break;
                }
            }
        }
        if (!charPayload && parsed.vir_delta) {
            for (const [k, v] of Object.entries(parsed.vir_delta)) {
                if (canonicalizeName(k).canonical === expectedName) {
                    charPayload = { name: k, ...v };
                    break;
                }
            }
        }
        if (!charPayload) {
            throw new Error(`AI returned a vir block but no entry for "${name}"`);
        }

        returnedName = canonicalizeName(charPayload.name).canonical;
        newVir = flatCharToNested(charPayload);
    } catch (packetErr) {
        const parsedCard = parseRefreshCharacterBlock(blockText, name);
        if (!parsedCard) {
            throw new Error(`could not parse vir packet: ${packetErr.message}`);
        }
        returnedName = canonicalizeName(parsedCard.name).canonical;
        newVir = parsedCard.vir;
    }
    if (returnedName !== expectedName) {
        throw new Error(`AI returned "${returnedName}" instead of "${expectedName}"`);
    }
    if (!newVir || !Object.keys(newVir).length) {
        throw new Error('parsed refresh block but no VIR fields were found');
    }

    // A sparse reply used to abort the refresh. The merge below keeps every
    // stored field the reply left out, so a short reply is safe; just note it.
    if (existing) {
        const oldVir = entryVir(existing);
        const oldPopulated = VIR_CORE_ANCHORS.filter(k => {
            const v = oldVir[k] || (k === 'skin_fur_scales' && (oldVir.skin || oldVir.fur || oldVir.scales));
            return typeof v === 'string' && v.trim().length > 0;
        }).length;
        const newPopulated = VIR_CORE_ANCHORS.filter(k => {
            const v = newVir[k] || (k === 'skin_fur_scales' && (newVir.skin || newVir.fur || newVir.scales));
            return typeof v === 'string' && v.trim().length > 0;
        }).length;
        if (oldPopulated > 2 && newPopulated < Math.ceil(oldPopulated * 0.5)) {
            log(`Refresh: sparse reply for ${name} (${newPopulated}/${oldPopulated} core fields); stored fields are kept`);
        }
    }

    // Apply through the identity lock, the same path a packet takes, so a
    // refresh cannot reword locked face/body fields (use /vir-unlock or the
    // row's Unlock button first). A wholesale replace used to drop the
    // CHANGED history and silently change hair and eyes.
    let keptNote = '';
    if (existing) {
        const delta = { ...newVir };
        delete delta.changes;
        const notesBefore = pendingIdentityNotes.length;
        applyDelta(data, name, delta);
        const notes = pendingIdentityNotes.splice(notesBefore);
        if (notes.length) keptNote = ' (locked identity fields kept; Unlock first to change them)';
    } else {
        upsertCharacter(data, name, { vir: newVir });
    }
    await saveWorldInfo(worldName, data, true);
    await updateWorldInfoList();
    // v6.1 — record success timestamp for debounce.
    _refreshLastSuccess.set(String(name).toLowerCase(), Date.now());
    log(`Refresh: ${name} updated${keptNote}`);
    if (typeof toastr !== 'undefined' && !opts.silent) {
        toastr.success(`Refreshed ${name}${keptNote}`, 'FF4 VIR', { timeOut: 4000 });
    }
}

// v6.1 — batch refresh: iterate all characters sequentially. Per-char
// debounce is bypassed (the user explicitly opted in by clicking "Refresh
// all"). Progress is reported via a single sticky toastr that updates as
// each character completes. Aborts cleanly on first error.
async function batchRefreshAllCharacters() {
    if (_batchRefreshActive) {
        if (typeof toastr !== 'undefined') toastr.info('Batch refresh already running.', 'FF4 VIR');
        return;
    }
    const worldName = currentWorldName();
    if (!worldName) {
        if (typeof toastr !== 'undefined') toastr.warning('No active chat.', 'FF4 VIR');
        return;
    }
    const data = await loadWorldInfo(worldName);
    if (!data) {
        if (typeof toastr !== 'undefined') toastr.error('Could not load lorebook.', 'FF4 VIR');
        return;
    }
    const chars = characterEntries(data).map(([, e]) => characterEntryName(e)).filter(Boolean);
    if (!chars.length) {
        if (typeof toastr !== 'undefined') toastr.info('No characters to refresh.', 'FF4 VIR');
        return;
    }
    if (!confirm(`Refresh ${chars.length} character(s)? This will send one AI generation per character (≈${chars.length} extra generations).`)) return;

    _batchRefreshActive = true;
    const errors = [];
    let progressToast = null;
    try {
        for (let i = 0; i < chars.length; i++) {
            const name = chars[i];
            if (typeof toastr !== 'undefined') {
                if (progressToast?.toastId) toastr.clear(progressToast);
                progressToast = toastr.info(`Refreshing ${i + 1}/${chars.length}: ${name}…`, 'FF4 VIR', { timeOut: 0 });
            }
            try {
                await refreshCharacterViaAI(name, { bypassDebounce: true, silent: true });
            } catch (err) {
                errors.push(`${name}: ${err?.message || err}`);
                warn(`Batch refresh failed for ${name}:`, err);
            }
        }
    } finally {
        _batchRefreshActive = false;
        if (progressToast && typeof toastr !== 'undefined') toastr.clear(progressToast);
    }
    if (typeof toastr !== 'undefined') {
        if (errors.length) {
            toastr.warning(`Batch refresh complete with ${errors.length} error(s). See console.`, 'FF4 VIR', { timeOut: 8000 });
            console.warn(`[${EXT}] Batch refresh errors:`, errors);
        } else {
            toastr.success(`Batch refresh complete: ${chars.length} character(s) refreshed.`, 'FF4 VIR', { timeOut: 5000 });
        }
    }
    renderCharacterList();
    updateStatus();
}

// ============================================================================
// EXPORT / IMPORT / RESET
// ============================================================================
async function exportCurrentVir() {
    const worldName = currentWorldName();
    if (!worldName) return toastr.warning('No active VIR lorebook.', 'FF4 VIR');
    const data = await loadWorldInfo(worldName);
    if (!data) return toastr.warning('Failed to load lorebook.', 'FF4 VIR');
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = `${worldName}.json`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}
async function importVirFile(file) {
    if (!file) return;
    try {
        const text = await file.text();
        const data = JSON.parse(text);
        const worldName = currentWorldName();
        if (!worldName) return toastr.warning('No active chat.', 'FF4 VIR');
        await saveWorldInfo(worldName, data, true);
        await updateWorldInfoList();
        toastr.success('VIR imported.', 'FF4 VIR');
        updateStatus();
    } catch (e) { toastr.error(`Import failed: ${e.message}`, 'FF4 VIR'); }
}
async function resetCurrentChatVir() {
    const worldName = currentWorldName();
    if (!worldName) return;
    if (isVirWorldName(worldName)) {
        if (!confirm('Reset all VIR data for current chat? This deletes the lorebook.')) return;
        await deleteVirWorld(worldName);
        await updateWorldInfoList();
        toastr.info('Chat VIR reset.', 'FF4 VIR');
        updateStatus();
        return;
    }
    if (!confirm('Reset FF4 VIR entries for this chat? This will remove FF4-managed VIR entries from the current chat lorebook but keep the lorebook itself.')) return;
    const removed = await clearVirEntriesFromWorld(worldName);
    await setChatOverrides({ ...getChatOverrides(), mergeIntoChatLore: false });
    toastr.info(`Removed ${removed} FF4 VIR entr${removed === 1 ? 'y' : 'ies'} from "${worldName}".`, 'FF4 VIR');
    updateStatus();
    return;
}

// ============================================================================
// BOOTSTRAP
// ============================================================================
// v6 — P1-5 fix: listener idempotency. Earlier versions registered listeners
// at every init (boot, settings reload, debug menu reset). Toggling the
// extension or reloading settings would accumulate handlers, so each event
// fired N+1 times after N toggles. The flag below makes attachListeners()
// a no-op on the second call.
let _listenersAttached = false;
function attachListeners() {
    if (_listenersAttached) return;
    _listenersAttached = true;
    // 6.10.0: prompt-time copies only; the lorebook files keep every row.
    eventSource.on(event_types.WORLDINFO_ENTRIES_LOADED, ({ globalLore, characterLore, chatLore, personaLore } = {}) => {
        const lists = [globalLore, characterLore, chatLore, personaLore];
        try { if (twoPassActive()) applyTwoPassFilter(lists); else applyStateOnce(lists); } catch (e) { warn('state-once failed', e); }
        // 6.21.0: look and clothes once; cards and scene at depth 1 for the provider's prefix cache.
        try { if (!twoPassActive()) { applySlimCards(lists); applyCacheDepth(lists); } } catch (e) { warn('slim cards failed', e); }
        // 6.16.0: the player's newest message says time passed: one line for the reply that answers it.
        try { applyTimeJump(lists, _genType, twoPassActive()); } catch (e) { warn('time jump line failed', e); }
    });
    eventSource.on(event_types.CHAT_CHANGED, async () => {
        // The miss streak belongs to one conversation; carrying it into another
        // chat injected "your last 5 replies skipped vir" from turn one.
        settings().consecutiveMisses = 0;
        await activateCurrentWorld();
        renderCharacterList();
        if (settings().dialogueColorEnabled) setTimeout(applyDialogueColors, 200);
    });
    eventSource.on(event_types.CHAT_CREATED, async () => {
        await activateCurrentWorld();
        renderCharacterList();
    });
    eventSource.on(event_types.GROUP_CHAT_CREATED, async () => {
        await activateCurrentWorld();
        renderCharacterList();
    });
    // The image profile follows the chat-completion preset (profileForPreset): every preset change, and once at boot.
    eventSource.on(event_types.PRESET_CHANGED, async (data = {}) => {
        if (data?.apiId !== 'openai') return;
        try { await followPreset(data.name); } catch (e) { warn('followPreset failed:', e?.message); }
        // 6.13.0: a connection profile that loads the other preset of a pair is put back to the Reply mode's preset.
        try { await applyReplyMode(); await updateStatus(); } catch (e) { warn('Reply mode follow failed:', e?.message); }
    });
    eventSource.on(event_types.APP_READY, async () => {
        try { await followPreset(getContext()?.chatCompletionSettings?.preset_settings_openai); } catch (e) { warn('followPreset failed:', e?.message); }
    });
    eventSource.on(event_types.CHAT_DELETED, cleanupVirForDeletedChat);
    eventSource.on(event_types.GROUP_CHAT_DELETED, cleanupVirForDeletedChat);

    // ── GENERATION_ENDED — parse VIR data + strip msg.mes (RPG HUD pattern) ──
    // This fires once after the full AI response. Safe to modify msg.mes and
    // saveChat() here without racing ComfyUI's async image injection.
    eventSource.on(event_types.GENERATION_STARTED, onGenerationStartedForMisses);
    eventSource.on(event_types.GENERATION_ENDED, handleGenerationEnded);

    // ── 6.12.0 — the stored rows follow the swipe on screen and deleted replies ──
    eventSource.on(event_types.MESSAGE_SWIPED, (mesId) => withVirLock(() => historyOnSwiped(mesId)).catch(e => warn('VIR backup (swipe):', e?.message || e)));
    eventSource.on(event_types.MESSAGE_DELETED, () => withVirLock(() => historyOnDeleted()).catch(e => warn('VIR backup (delete):', e?.message || e)));

    // ── 6.13.0 — request 2 belongs to one reply: anything that replaces or removes that reply drops it ──
    // 6.14.0: each of these ends with the reconcile step, which looks at the last reply and offers what is missing.
    eventSource.on(event_types.MESSAGE_SWIPED, () => { if (_passPlanned) _planDropped = true; picPass.cancel('swipe'); reconcileSoon('swipe', 900); });
    eventSource.on(event_types.MESSAGE_DELETED, () => { if (_passPlanned) _planDropped = true; picPass.cancel('delete'); reconcileSoon('delete', 900); });
    eventSource.on(event_types.CHAT_CHANGED, () => {
        if (_passPlanned) _planDropped = true;
        picPass.cancel('chat changed');
        if (_passState.kind !== 'running') passLineShow('', { kind: 'idle' });
        reconcileSoon('chat opened', 2500);
    });
    // Stop while a message waits for request 2 ends that message's generation only; request 2 goes on.
    if (event_types.GENERATION_STOPPED) eventSource.on(event_types.GENERATION_STOPPED, () => {
        if (_sendWaiting) _holdStop = true; else _genStopped = true;
        reconcileSoon('stopped', 1200);
    });

    // ── MESSAGE_RECEIVED — DOM-only strip (never touch msg.mes) ──
    // Removes rendered ```vir fences from the visible DOM during streaming.
    eventSource.on(event_types.MESSAGE_RECEIVED, handleMessageReceived);

    // ── CHARACTER_MESSAGE_RENDERED — DOM-only strip after full render ──
    // Catches any VIR content that survived into the final rendered HTML.
    eventSource.on(event_types.CHARACTER_MESSAGE_RENDERED, async (mesId) => {
        await handleMessageRendered(mesId);
        if (settings().dialogueColorEnabled) applyDialogueColors();
    });
}

jQuery(async () => {
    settings();
    renderSettings();
    attachListeners();
    registerSlashCommands();
    installSendGuard();
    installPicSlots();
    await activateCurrentWorld();
    pruneStaleWorldRecords();
    log(`v${VERSION} initialized (RPG-HUD-aligned event model)`);
});

// ── v5.5 dialogue colour CSS application ────────────────────────────────────
// Reads voice_lock.dialogue_color for each character in the current chat's VIR
// world and applies the colour to that character's .name_text label in chat DOM.
// Pure DOM styling — no markdown injection, no message mutation.
async function getDialogueColorMap() {
    if (isVirDisabledForChat()) return new Map();
    const worldName = currentWorldName();
    if (!worldName) return new Map();
    const data = await loadWorldInfo(worldName).catch(() => null);
    if (!data) return new Map();
    const map = new Map();
    for (const [, entry] of characterEntries(data)) {
        const name = characterEntryName(entry);
        const vir = entryVir(entry);
        const color = String(vir?.voice_lock?.dialogue_color || '').trim();
        if (name && /^#[0-9a-f]{3,8}$/i.test(color)) {
            map.set(name.toLowerCase(), color);
        }
    }
    return map;
}

async function applyDialogueColors() {
    try {
        const map = await getDialogueColorMap();
        if (!map.size) return;
        document.querySelectorAll('#chat .mes .name_text').forEach(node => {
            const label = String(node.textContent || '').trim().toLowerCase();
            if (!label) return;
            // Match exact, or first-word match (handles "Belne the Bold")
            let color = map.get(label);
            if (!color) {
                const first = label.split(/\s+/)[0];
                if (first) color = map.get(first);
            }
            if (color) node.style.color = color;
            else node.style.removeProperty('color');
        });
    } catch (err) {
        warn('applyDialogueColors failed', err?.message);
    }
}

