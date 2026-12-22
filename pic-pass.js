// FF4 VIR — request 2 of the two-request mode ("story first, pictures second").
// The story request writes prose with bare <pic> markers. This module sends ONE more request with the picture rules,
// the stored rows and that reply, and hands back the model's VIR packet and its <pic prompt> tags. The tags are placed
// word for word; nothing the model wrote is edited.
// No SillyTavern imports here: index.js passes everything in (createPicPass(deps)), so the harness can stub it.
//
// 6.14.0 (2026-11-27) rebuild after a code review found the answer reader fragile:
//  - the packet is the LAST closed ```vir fence, the pictures are the tags after it (drafts before it are ignored);
//  - a tag may run over several lines; with more tags than markers the last ones win;
//  - a marker without a picture is never deleted, it stays and is offered again;
//  - one time limit for the whole job, and a replaced job can no longer touch the new job's state.

/** A bare marker: <pic>, <pic/>, <pic />, optionally with a stray closer. Never a tag that has attributes. */
export const PIC_MARKER_RE = /<pic\s*\/?>(?:[ \t]*<\/pic>)?/gi;
const FULL_TAG_RE = /<pic\b(?:[^<>"']|"[^"]*"|'[^']*')*>/gi;

export function countMarkers(text) {
    return (String(text || '').match(PIC_MARKER_RE) || []).length;
}
export function hasFullPicTag(text) {
    return /<pic\b[^>]*\bprompt\s*=/i.test(String(text || ''));
}
function fullTags(text) {
    return (String(text || '').match(FULL_TAG_RE) || []).filter(t => /\bprompt\s*=/i.test(t));
}

/** A reply without markers: one after its first and one after its last story paragraph (the details blocks come later). */
export function autoMarkers(text) {
    const src = String(text || '');
    const cut = src.search(/<details\b/i);
    const head = cut >= 0 ? src.slice(0, cut) : src;
    const tail = cut >= 0 ? src.slice(cut) : '';
    const lines = head.split('\n');
    let inFence = false;
    const story = lines.map((l) => {
        const t = l.trim();
        if (/^```/.test(t)) { inFence = !inFence; return false; }
        if (inFence || !t) return false;
        if (/^\*\*[^*\n]*\|[^*\n]*\*\*$/.test(t)) return false;          // the bold header line
        if (/^<\/?(?:pic|div|summary|small)\b/i.test(t) || /^!\[/.test(t)) return false;
        return true;
    });
    const ends = [];
    for (let i = 0; i < lines.length; i++) if (story[i] && !story[i + 1]) ends.push(i);
    if (!ends.length) return src;
    const picks = [...new Set([ends[0], ends[ends.length - 1]])].sort((a, b) => b - a);
    for (const i of picks) lines.splice(i + 1, 0, '<pic>');
    const joined = lines.join('\n');
    return tail ? `${joined.replace(/\s*$/, '')}\n${tail}` : joined;
}

/** The reply as request 2 sees it: open markers numbered; Options, pictures already there, colour tags and packets removed. */
export function replyForPass(text) {
    let n = 0;
    const out = String(text || '')
        .replace(/```vir\b[\s\S]*?```/gi, '')
        .replace(/<details\s+class="player-suggestions"[^>]*>[\s\S]*?<\/details>/gi, '')
        .replace(/!\[[^\]\n]*\]\([^)\n]*\)/g, '')
        .replace(FULL_TAG_RE, t => (/\bprompt\s*=/i.test(t) ? '' : t))
        .replace(/<\/?font\b[^>]*>/gi, '')
        .replace(PIC_MARKER_RE, () => `[PIC ${++n}]`)
        .replace(/(?:[ \t]*\r?\n){3,}/g, '\n\n')
        .trim();
    return { text: out, markers: n };
}

/** A chat message as plain story text: no picture prompts, pictures, markers, vir fences, thoughts, options or markup. */
export function earlierText(mes) {
    return String(mes || '')
        .replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '')
        .replace(/```vir\b[\s\S]*?```/gi, '')
        .replace(/<details\b[^>]*>[\s\S]*?<\/details>/gi, '')
        .replace(/!\[[^\]\n]*\]\([^)\n]*\)/g, '')
        .replace(FULL_TAG_RE, '')
        .replace(PIC_MARKER_RE, '')
        .replace(/<\/?[a-z][^>]*>/gi, '')
        .replace(/(?:[ \t]*\r?\n){3,}/g, '\n\n')
        .trim();
}
/**
 * The story text request 2 gets as EARLIER for the reply at `index`: what stood in the chat before the player's
 * message that this reply answers. Usually one exchange (the reply before, and the player's message before that);
 * with `all` (nothing is stored yet) as much of the chat as fits `cap`, newest kept. On the first turn that is the
 * greeting. Long messages keep their END (`each` characters): the end of a reply is where everyone is now.
 */
export function earlierFor(chat, index, { all = false, cap = 8000, each = 3000 } = {}) {
    const list = Array.isArray(chat) ? chat : [];
    let end = index;
    for (let i = index - 1; i >= 0; i--) { if (list[i]?.is_system) continue; if (list[i]?.is_user) end = i; break; }
    const line = (m) => {
        let t = earlierText(m.mes);
        if (!t) return '';
        if (t.length > each) t = `…${t.slice(-each)}`;
        return `${m.is_user ? 'PLAYER' : 'STORY'}: ${t}`;
    };
    const picked = [];
    let used = 0, stories = 0;
    for (let i = end - 1; i >= 0; i--) {
        const m = list[i];
        if (!m || m.is_system) continue;
        if (!all && stories >= 1 && !m.is_user) break;          // one exchange: stop at the story reply before it
        const t = line(m);
        if (t) {
            if (used + t.length > cap && picked.length) break;
            picked.unshift(t); used += t.length;
        }
        if (!m.is_user) stories++;
        else if (!all && stories >= 1) break;                    // the player's message that led to that reply
    }
    return picked.join('\n\n');
}

/**
 * Splits request 2's answer into the packet text (handed to the normal VIR packet reader) and the picture tags.
 * `wanted` = number of open markers; with more tags than that the LAST ones are the answer (earlier ones are drafts).
 */
export function parseAnswer(raw, wanted = 0) {
    const s = String(raw || '').replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '').trim();
    const fences = [...s.matchAll(/```vir\b[\s\S]*?```/gi)];
    let packetText = '';
    let after = 0;
    if (fences.length) {
        const f = fences[fences.length - 1];
        packetText = f[0];
        after = f.index + f[0].length;
    } else if (/"schema"\s*:\s*3/.test(s)) {
        // No closed fence: the packet reader finds a bare schema-3 line itself; hand it the text before the first tag.
        const first = s.search(/<pic\b[^<>]*\bprompt\s*=/i);
        packetText = (first >= 0 ? s.slice(0, first) : s).trim();
        if (!/"schema"\s*:\s*3/.test(packetText)) packetText = '';
    }
    let tags = fullTags(s.slice(after));
    if (!tags.length && after > 0) tags = fullTags(s.slice(0, fences[fences.length - 1].index));   // pictures written before the fence
    // A tag written over several lines: the line breaks become spaces. Words are never touched.
    tags = tags.map(t => t.replace(/[ \t]*\r?\n[ \t]*/g, ' ').trim());
    if (wanted > 0 && tags.length > wanted) tags = tags.slice(tags.length - wanted);
    return { tags, packetText, hasPacket: !!packetText };
}

/** Puts the k-th tag at the k-th open marker, word for word. A marker without a tag STAYS (it is offered again). */
export function placeTags(mes, tags) {
    let k = 0, placed = 0, left = 0;
    const list = Array.isArray(tags) ? tags : [];
    const out = String(mes || '').replace(PIC_MARKER_RE, (m) => {
        const tag = list[k++];
        if (tag) { placed++; return tag; }
        left++;
        return m;
    });
    return { mes: out, placed, left, removed: 0, unused: Math.max(0, list.length - placed) };
}

function contentOf(data) {
    const c = data?.choices?.[0]?.message?.content ?? data?.content ?? data?.text ?? '';
    return Array.isArray(c) ? c.map(p => (typeof p === 'string' ? p : p?.text || '')).join('') : String(c || '');
}

/**
 * deps: getContext, settings, warn, log,
 *       pair() -> {one, two, pic} | null, rules(pair) -> system text, card() -> text,
 *       state(job) -> {cards[], scene, picBlock}, prepare(job) (before anything is read), ready(job) (before apply),
 *       touched(job) (the reply text was changed by code), mark(job), chatId(), lastMainEnd(),
 *       apply(job, parsed, answer) -> {ok, reason?, placed?, left?, packets?}, status(kind, info)
 */
export function createPicPass(deps) {
    let job = null, seq = 0, lastEnd = 0, requestFn = null, last = null;
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    // thinking: '' = as the rules preset says, 'low', 'off' (request 2 only; no preset file is changed)
    const cfg = () => ({ maxTokens: 8000, timeoutMs: 360000, profileId: '', thinking: '', earlier: true, ...(deps.settings().twoPass || {}) });

    /** Where request 2 goes. "Another connection" ticked and a profile chosen: that connection profile (its provider,
     *  model, key and address). Otherwise the connection the story request uses right now: the API panel as it stands,
     *  also after a model was changed there by hand without saving the profile. */
    function target() {
        const ctx = deps.getContext();
        const c = cfg();
        const reroute = c.reroute === true || (c.reroute === undefined && !!c.profileId);
        if (reroute && c.profileId) {
            const cm = ctx.extensionSettings?.connectionManager;
            const profile = (cm?.profiles || []).find(x => x.id === c.profileId);
            if (!profile) throw new Error('the connection profile chosen for request 2 no longer exists: choose another one or untick "Request 2 on another connection"');
            const map = ctx.ConnectionManagerRequestService.validateProfile(profile);
            if (map?.selected !== 'openai' || !map.source) throw new Error(`connection profile "${profile.name}" is not a chat-completion profile`);
            const url = profile['api-url'];
            return { source: map.source, model: String(c.models?.[profile.id] || '').trim() || profile.model, via: profile.name, extra: { secret_id: profile['secret-id'], custom_url: url, vertexai_region: url, zai_endpoint: url,
                siliconflow_endpoint: url, minimax_endpoint: url, pollinations_endpoint: url, custom_prompt_post_processing: profile['prompt-post-processing'] } };
        }
        // Same connection: the address fields come from the live settings, never from the rules preset's own copy.
        const s = ctx.chatCompletionSettings || {};
        const extra = {};
        for (const k of ['custom_url', 'vertexai_region', 'zai_endpoint', 'siliconflow_endpoint', 'minimax_endpoint', 'pollinations_endpoint']) if (s[k]) extra[k] = s[k];
        return { source: s.chat_completion_source, model: ctx.getChatCompletionModel?.(), via: '', extra };
    }
    /** NanoGPT refuses requests that follow each other too quickly; every other source needs no pause. */
    function gapMs() {
        const g = cfg().gapMs;
        if (Number.isFinite(g)) return Math.max(0, Number(g));
        try { return /nanogpt/i.test(String(target().source || '')) ? 2000 : 0; } catch { return 0; }
    }

    async function defaultRequest({ messages, signal, maxTokens, pair }) {
        const ctx = deps.getContext();
        const { source, model, extra } = target();
        if (!source || !model) throw new Error('no model for request 2: connect the API or choose a connection profile');
        const svc = ctx.ChatCompletionService;
        const preset = ctx.getPresetManager('openai')?.getCompletionPresetByName(pair.pic);
        if (!preset) throw new Error(`rules preset "${pair.pic}" not found`);
        // The PIC preset's own samplers; type 'quiet' (background), never streamed. "Request 2 thinking" overrides the
        // reasoning effort for this one request only.
        const thinking = String(cfg().thinking || '');
        const override = { chat_completion_source: source };
        if (thinking === 'low') Object.assign(override, { reasoning_effort: 'low', show_thoughts: false });
        else if (thinking === 'off') Object.assign(override, { reasoning_effort: 'min', show_thoughts: false });
        const payload = await svc.presetToGeneratePayload(preset, override,
            { stream: false, messages, model, chat_completion_source: source, max_tokens: maxTokens, ...extra });
        const data = await svc.sendRequest(payload, false, signal);
        return { content: contentOf(data), finish: data?.choices?.[0]?.finish_reason || '', usage: data?.usage || null, model };
    }

    async function buildMessages(j, pair) {
        const ctx = deps.getContext();
        const chat = ctx.chat || [];
        if (!j.packetOnly && !countMarkers(j.msg.mes) && !hasFullPicTag(j.msg.mes) && !/!\[generated image\]/i.test(j.msg.mes)) {
            const withMarkers = autoMarkers(j.msg.mes);
            if (withMarkers !== j.msg.mes) { j.msg.mes = withMarkers; j.autoMarkers = true; try { deps.touched?.(j); } catch { /* cosmetic */ } }
        }
        const reply = replyForPass(j.msg.mes);
        j.markers = j.packetOnly ? 0 : reply.markers;
        let player = '';
        for (let i = j.index - 1; i >= 0; i--) if (chat[i]?.is_user) { player = replyForPass(chat[i].mes).text; break; }
        const lastPics = [];
        for (let i = j.index - 1; i >= 0 && !lastPics.length; i--) {
            const p = chat[i]?.extra?.inlineImagePrompts;
            if (chat[i] && !chat[i].is_user && p) for (const v of (Array.isArray(p) ? p : Object.values(p))) if (typeof v === 'string' && v.trim()) lastPics.push(v.trim());
        }
        const st = (await deps.state(j)) || {};
        const stateText = [
            st.picBlock || '(no [PIC_BLOCK] yet: nobody is stored, every person in THE REPLY is a new person; EARLIER says where they are and what they wear)',
            st.scene || '',
            ...(st.cards || []),
        ].filter(Boolean).join('\n\n');
        // EARLIER: the story just before this turn. One exchange, or the chat so far while nothing is stored yet.
        const earlier = cfg().earlier === false ? '' : earlierFor(chat, j.index, { all: !st.picBlock });
        const n = j.markers;
        const which = Array.from({ length: n }, (_, k) => `line ${k + 1} shows the beat just above [PIC ${k + 1}]`).join(', ');
        // The answer_shape shows two picture lines (the usual reply). One marker or more than two: said in plain words.
        const more = n === 1 ? ' This reply has ONE marker: write only the first <pic> line of the answer_shape, no second one.'
            : n > 2 ? ` This reply has ${n} markers: after the two <pic> lines of the answer_shape write ${n - 2} more of the same kind as the second, one for each further marker.` : '';
        const ask = n
            ? `Write the answer now: the vir fence, then exactly ${n} <pic prompt> line${n === 1 ? '' : 's'} and no other picture line: ${which}.${more}`
            : 'THE REPLY has no [PIC n] marker. Write the answer now: only the vir fence, no <pic> line.';
        return [
            { role: 'system', content: deps.rules(pair) },
            { role: 'user', content: `CARD\n${deps.card() || '(no card text)'}` },
            { role: 'user', content: `STATE BEFORE\n${stateText}${lastPics.length ? `\n\nLAST PICTURES\n${lastPics.slice(0, 2).join('\n')}` : ''}` },
            { role: 'user', content: `${earlier ? `EARLIER\n${earlier}\n\n` : ''}PLAYER MESSAGE\n${player || '(none)'}\n\nTHE REPLY\n${reply.text}\n\n${ask}` },
        ];
    }

    async function run(j) {
        const started = Date.now();
        let outcome = { ok: false, reason: 'not started' };
        const live = () => job === j && !j.abort.signal.aborted;
        try {
            const pair = deps.pair();
            if (!pair) { outcome = { ok: false, reason: 'two-request mode is not active for this preset' }; return outcome; }
            if (live()) deps.status?.('running', { index: j.index });
            await deps.prepare?.(j);
            const messages = await buildMessages(j, pair);
            const c = cfg();
            const deadline = started + c.timeoutMs;
            let answer = null, err = null;
            for (let attempt = 0; attempt < 2 && !j.abort.signal.aborted; attempt++) {
                const wait = gapMs() - (Date.now() - Math.max(lastEnd, deps.lastMainEnd?.() || 0));
                if (wait > 0) await sleep(wait);
                if (j.abort.signal.aborted) break;
                const left = deadline - Date.now();
                if (left <= 0 || (attempt && left < Math.min(20000, c.timeoutMs / 4))) { err = err || new Error('no time left'); break; }
                const timer = new AbortController();
                const t = setTimeout(() => timer.abort(new Error('timeout')), left);
                const onAbort = () => timer.abort(new Error('cancelled'));
                j.abort.signal.addEventListener('abort', onAbort, { once: true });
                try {
                    answer = await (requestFn || defaultRequest)({ messages, signal: timer.signal, maxTokens: c.maxTokens, pair, attempt, thinking: c.thinking });
                    err = null;
                } catch (e) { err = e; }
                clearTimeout(t);
                j.abort.signal.removeEventListener('abort', onAbort);
                lastEnd = Date.now();
                if (answer) break;
                // A request that ran into the time limit is not sent again: on a slow model the second try only
                // doubles the wait. Quick failures (429, a network error) still get their one retry.
                if (timer.signal.aborted && !j.abort.signal.aborted) { err = new Error(`no answer within ${Math.round(c.timeoutMs / 1000)} s (the model is slow right now)`); break; }
            }
            if (j.abort.signal.aborted) { outcome = { ok: false, cancelled: true, reason: `cancelled (${j.cancelled || 'stopped'})` }; return outcome; }
            if (!answer) { outcome = { ok: false, reason: `request 2 failed: ${err?.message || err || 'no answer'}` }; return outcome; }
            const parsed = parseAnswer(answer.content, j.markers);
            if (!parsed.hasPacket && !parsed.tags.length) {
                outcome = { ok: false, reason: answer.finish === 'length' ? 'request 2 ran out of tokens before it wrote anything (thinking used them up)' : 'request 2 answered without a vir fence or a <pic> line' };
                return outcome;
            }
            if (answer.finish === 'length' && parsed.tags.length < j.markers) {
                outcome = { ok: false, reason: `request 2 was cut off by the token limit (${parsed.tags.length} of ${j.markers} pictures written)` };
                return outcome;
            }
            await deps.ready?.(j);
            if (j.abort.signal.aborted) { outcome = { ok: false, cancelled: true, reason: `cancelled (${j.cancelled || 'stopped'})` }; return outcome; }
            outcome = await deps.apply(j, parsed, answer) || { ok: false, reason: 'not applied' };
            outcome.usage = answer.usage || null; outcome.model = answer.model || '';
            return outcome;
        } catch (e) {
            outcome = { ok: false, reason: `request 2 failed: ${e?.message || e}` };
            return outcome;
        } finally {
            outcome.ms = Date.now() - started; outcome.index = j.index; outcome.markers = j.markers || 0; outcome.token = j.token;
            // A job that was replaced by a newer one must not touch the newer job's state or its status line.
            const mine = job === j;
            if (mine) job = null;
            if (mine || !job) {
                last = outcome;
                try { deps.status?.(outcome.ok ? 'done' : (outcome.cancelled ? 'cancelled' : 'failed'), outcome); } catch { /* status is cosmetic */ }
            }
            try { deps.ended?.(j, outcome); } catch { /* cosmetic */ }
        }
    }

    return {
        /** Starts request 2 for the reply at `index`. Returns the job's promise (never rejects). */
        start(index, { packetOnly = false } = {}) {
            const ctx = deps.getContext();
            const msg = ctx.chat?.[index];
            if (!msg || msg.is_user || msg.is_system) return Promise.resolve({ ok: false, reason: 'no reply at that index' });
            if (job) { job.cancelled = 'replaced'; job.abort.abort(); }
            const j = { token: `${Date.now()}-${++seq}`, index, msg, swipeId: Number(msg.swipe_id) || 0, packetOnly: !!packetOnly,
                chatId: deps.chatId ? deps.chatId() : (ctx.chatId ?? ctx.getCurrentChatId?.()), abort: new AbortController(), markers: 0 };
            job = j;
            try { deps.mark?.(j); } catch (e) { deps.warn?.('request 2 mark failed:', e?.message || e); }
            j.promise = run(j);
            return j.promise;
        },
        cancel(reason = 'stopped') { if (job) { job.cancelled = reason; job.abort.abort(); return true; } return false; },
        busy: () => !!job,
        current: () => job,
        idle: () => (job ? job.promise.then(() => {}, () => {}) : Promise.resolve()),
        last: () => last,
        timeoutMs: () => cfg().timeoutMs,
        setRequest(fn) { requestFn = typeof fn === 'function' ? fn : null; },
        /** Where request 2 would go right now: { source, model, via } (via = profile name, '' = same connection). */
        target() { const t = target(); return { source: t.source, model: t.model, via: t.via, extra: t.extra }; },
        buildMessagesFor(index) { const ctx = deps.getContext(); const msg = ctx.chat?.[index]; return msg ? buildMessages({ index, msg: { ...msg } }, deps.pair() || { pic: '' }) : null; },
    };
}
