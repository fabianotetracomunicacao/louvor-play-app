import {
    createServerSupabase, normalizePhone, scaleIdPattern, sendOmniMessage, sendOmniText,
} from '../server/omni.js';

const nativeOrigins = new Set(['https://localhost', 'http://localhost', 'capacitor://localhost']);

async function findRow(supabase, table, fields, id) {
    const { data, error } = await supabase.from(table).select(fields).eq('id', id).maybeSingle();
    if (error) throw error;
    return data;
}

async function canSendInvite(supabase, setlist, userId) {
    if (setlist.created_by === userId) return true;
    if (!setlist.playlist_id) return false;

    const playlist = await findRow(supabase, 'playlists', 'owner_id', setlist.playlist_id);
    if (playlist?.owner_id === userId) return true;
    if (!setlist.is_collaborative) return false;

    const { data, error } = await supabase.from('playlist_members').select('status')
        .eq('playlist_id', setlist.playlist_id).eq('user_id', userId).maybeSingle();
    if (error) throw error;
    return ['active', 'accepted'].includes(data?.status);
}

function formatDate(setlist) {
    if (!setlist.date) return 'data a definir';
    const date = new Date(String(setlist.date).slice(0, 10) + 'T12:00:00Z');
    if (Number.isNaN(date.getTime())) return 'data a definir';
    const day = date.toLocaleDateString('pt-BR', {
        weekday: 'long', day: '2-digit', month: '2-digit', timeZone: 'America/Sao_Paulo',
    });
    return setlist.service_time ? day + ' às ' + setlist.service_time.slice(0, 5) : day;
}

function templateText(value) {
    return value.replace(/\s+/g, ' ').trim();
}

function musicianName(musician) {
    return templateText(musician.name || musician.full_name || '').slice(0, 120) || 'Músico(a)';
}

function eventDetails(setlist) {
    return [
        templateText(setlist.name || setlist.title || '').slice(0, 120) || 'Culto',
        formatDate(setlist),
    ];
}

function templateContent(name, values, buttons = []) {
    return {
        type: 'TEMPLATE',
        attachments: [{
            template: {
                name,
                language: { policy: 'deterministic', code: process.env.OMNI_SCALE_TEMPLATE_LANGUAGE || 'pt_BR' },
                components: [
                    { type: 'body', parameters: values.map(text => ({ type: 'text', text })) },
                    ...buttons.map((button, index) => ({
                        type: 'button', sub_type: 'quick_reply', index: String(index),
                        parameters: [{ type: 'payload', payload: button.id }],
                    })),
                ],
            },
        }],
    };
}

async function loadSongs(supabase, setlistId) {
    const songs = [];
    const pageSize = 200;
    for (let offset = 0; ; offset += pageSize) {
        const { data, error } = await supabase.from('setlist_items')
            .select('song:songs(title,artist)').eq('setlist_id', setlistId)
            .not('song_id', 'is', null).order('position').order('id')
            .range(offset, offset + pageSize - 1);
        if (error) throw error;
        for (const { song } of data) {
            const title = templateText(song?.title || '');
            if (!title) continue;
            const artist = templateText(song.artist || '');
            songs.push((songs.length + 1) + '. ' + title + (artist ? ' (' + artist + ')' : ''));
        }
        if (data.length < pageSize) return songs;
    }
}

function repertoireParts(songs, limit) {
    if (!songs.length) return ['Nenhuma música cadastrada.'];

    const parts = [];
    let current = '';
    for (const song of songs) {
        const next = current ? current + ' • ' + song : song;
        if (next.length <= limit) {
            current = next;
            continue;
        }
        if (current) parts.push(current);
        let entry = song;
        while (entry.length > limit) {
            let cut = limit;
            if (/[\uD800-\uDBFF]/.test(entry[cut - 1])) cut--;
            parts.push(entry.slice(0, cut));
            entry = entry.slice(cut);
        }
        current = entry;
    }
    if (current) parts.push(current);
    return parts;
}

function repertoireMessages(name, values, setlist, songs, buttons) {
    // Leave room for the fixed, approved text and each personalized field.
    const limit = 1024 - 240 - values.reduce((size, value) => size + value.length, 0);
    const [first, ...remaining] = repertoireParts(songs, limit);
    const continuation = process.env.OMNI_REPERTOIRE_CONTINUATION_TEMPLATE;
    if (remaining.length && !continuation) return null;

    return [
        templateContent(name, [...values, first], buttons),
        ...remaining.map((part, index) =>
            templateContent(continuation, [...eventDetails(setlist), (index + 2) + '/' + (remaining.length + 1), part])),
    ];
}

function inviteMessages(scale, musician, setlist, songs) {
    const values = [musicianName(musician), ...eventDetails(setlist), templateText(scale.role || '').slice(0, 120) || 'Músico(a)'];
    const buttons = [
        { id: 'scale_confirm:' + scale.id, title: 'Confirmar presença' },
        { id: 'scale_decline:' + scale.id, title: 'Não poderei tocar' },
    ];

    if (process.env.OMNI_SCALE_REPERTOIRE_TEMPLATE) {
        const messages = repertoireMessages(process.env.OMNI_SCALE_REPERTOIRE_TEMPLATE, values, setlist, songs, buttons);
        if (messages) return messages;
    }
    if (process.env.OMNI_SCALE_TEMPLATE) {
        return [templateContent(process.env.OMNI_SCALE_TEMPLATE, values, buttons)];
    }

    const [name, title, date, role] = values;
    const intro = '🎵 *LouvorPlay - Confirmação de escala*\n\nOlá, *' + name + '*! Você foi escalado para:\n' +
        '📌 ' + title + '\n📅 ' + date + '\n🎸 ' + role;
    const instructions = '\n\nToque em uma opção abaixo ou cite esta mensagem e responda 1 para confirmar ou 2 para recusar.';
    const repertoire = songs.length ? '\n\n🎶 *Repertório:*\n' + songs.join('\n') : '';
    const maxRepertoire = 1024 - intro.length - instructions.length;
    return [{
        type: 'INTERACTIVE_BUTTON',
        body: { message: intro + repertoire.slice(0, maxRepertoire) + instructions },
        attachments: buttons,
    }];
}

async function sendRemainingParts(phone, messages) {
    for (const content of messages) {
        const result = await sendOmniMessage(phone, content);
        if (!result.messageId) {
            console.warn('[omni send] Repertoire continuation not accepted', result.error);
            return false;
        }
    }
    return true;
}
async function claimSend(supabase, id, status, column) {
    const claimedAt = new Date().toISOString();
    const { data, error } = await supabase.from('setlist_scales').update({ [column]: claimedAt })
        .eq('id', id).eq('status', status).is(column, null).select('id').maybeSingle();
    if (error) throw error;
    return data ? claimedAt : null;
}

async function releaseClaim(supabase, id, column, claimedAt) {
    const { error } = await supabase.from('setlist_scales').update({ [column]: null })
        .eq('id', id).eq(column, claimedAt);
    if (error) throw error;
}

async function sendInvite(supabase, scale, musician, setlist, respond) {
    const phone = normalizePhone(musician?.whatsapp) || normalizePhone(musician?.phone);
    if (!phone) return respond({ skipped: true, reason: 'missing_phone' });
    if (scale.status !== 'PENDING') return respond({ skipped: true, reason: 'already_answered' });

    const songs = await loadSongs(supabase, scale.setlist_id);
    const [message, ...remaining] = inviteMessages(scale, musician, setlist, songs);

    const claimColumn = 'whatsapp_omni_invite_claimed_at';
    const claim = await claimSend(supabase, scale.id, 'PENDING', claimColumn);
    if (!claim) return respond({ skipped: true, reason: 'already_requested' });

    const result = await sendOmniMessage(phone, message);
    if (!result.messageId) {
        if (result.retryable) await releaseClaim(supabase, scale.id, claimColumn, claim);
        console.warn('[omni send] Invitation not accepted', result.error);
        return respond({ error: result.error }, 502);
    }

    const { error } = await supabase.from('setlist_scales').update({
        whatsapp_omni_message_id: result.messageId,
        whatsapp_sent_at: new Date().toISOString(),
    }).eq('id', scale.id).eq(claimColumn, claim);
    if (error) throw error;
    const { error: statusError } = await supabase.from('setlist_scales')
        .update({ whatsapp_status: 'SENT' }).eq('id', scale.id).eq('status', 'PENDING');
    if (statusError) throw statusError;
    const repertoireComplete = await sendRemainingParts(phone, remaining);
    if (!repertoireComplete) return respond({ success: true, partial: true });
    return respond({ success: true });
}

async function sendDeclineAlert(supabase, scale, musician, setlist, respond) {
    if (scale.status !== 'DECLINED' || !setlist.created_by) return respond({ skipped: true });
    const leader = await findRow(supabase, 'profiles', 'phone,whatsapp', setlist.created_by);
    const phone = normalizePhone(leader?.whatsapp) || normalizePhone(leader?.phone);
    if (!phone) return respond({ skipped: true, reason: 'missing_phone' });

    const claimColumn = 'whatsapp_omni_decline_claimed_at';
    const claim = await claimSend(supabase, scale.id, 'DECLINED', claimColumn);
    if (!claim) return respond({ skipped: true, reason: 'already_requested' });

    const message = '⚠️ *LouvorPlay - Alerta de escala*\n\n' +
        (musician?.name || musician?.full_name || 'Um músico') + ' informou que não poderá participar de ' +
        (setlist.title || setlist.name || 'Culto') + ' (' + formatDate(setlist) + ').\n\n' +
        'Acesse o LouvorPlay para atualizar a escala.';
    const result = await sendOmniText(phone, message);
    if (!result.messageId) {
        if (result.retryable) await releaseClaim(supabase, scale.id, claimColumn, claim);
        console.warn('[omni send] Leader alert not accepted', result.error);
        return respond({ error: result.error }, 502);
    }
    return respond({ success: true });
}

async function sendRepertoireUpdate(supabase, setlist, revision, respond) {
    const template = process.env.OMNI_SETLIST_UPDATE_TEMPLATE;
    if (!template) return respond({ skipped: true });
    if (setlist.whatsapp_repertoire_revision !== revision) return respond({ skipped: true, reason: 'stale_revision' });

    const [{ data: recipients, error }, songs] = await Promise.all([
        supabase.from('setlist_scales').select('id,user_id,whatsapp_omni_repertoire_revision')
            .eq('setlist_id', setlist.id).eq('status', 'CONFIRMED'),
        loadSongs(supabase, setlist.id),
    ]);
    if (error) throw error;

    const current = await findRow(supabase, 'setlists', 'whatsapp_repertoire_revision', setlist.id);
    if (current?.whatsapp_repertoire_revision !== revision) return respond({ skipped: true, reason: 'stale_revision' });

    let sent = 0;
    let failures = 0;
    for (let offset = 0; offset < recipients.length; offset += 8) {
        const outcomes = await Promise.allSettled(recipients.slice(offset, offset + 8).map(async recipient => {
            const previous = recipient.whatsapp_omni_repertoire_revision;
            if (previous === revision) return 'skipped';

            const musician = await findRow(supabase, 'profiles', 'name,full_name,phone,whatsapp', recipient.user_id);
            const phone = normalizePhone(musician?.whatsapp) || normalizePhone(musician?.phone);
            if (!phone) return 'skipped';

            const messages = repertoireMessages(template, [musicianName(musician), ...eventDetails(setlist)], setlist, songs);
            if (!messages) return 'failed';

            const column = 'whatsapp_omni_repertoire_revision';
            const claim = supabase.from('setlist_scales').update({ [column]: revision })
                .eq('id', recipient.id).eq('status', 'CONFIRMED');
            const { data, error: claimError } = await (previous ? claim.eq(column, previous) : claim.is(column, null))
                .select('id').maybeSingle();
            if (claimError) throw claimError;
            if (!data) return 'skipped';

            const [message, ...remaining] = messages;
            const result = await sendOmniMessage(phone, message);
            if (!result.messageId) {
                if (result.retryable) {
                    const { error: releaseError } = await supabase.from('setlist_scales')
                        .update({ [column]: previous }).eq('id', recipient.id).eq(column, revision);
                    if (releaseError) throw releaseError;
                }
                console.warn('[omni send] Setlist update not accepted', result.error);
                return 'failed';
            }
            return await sendRemainingParts(phone, remaining) ? 'sent' : 'failed';
        }));
        for (const outcome of outcomes) {
            if (outcome.status === 'rejected' || outcome.value === 'failed') failures++;
            else if (outcome.value === 'sent') sent++;
        }
    }
    return respond({ sent, failures }, failures ? 502 : 200);
}

export default {
    async fetch(request) {
        const origin = request.headers.get('origin');
        const headers = { 'Cache-Control': 'no-store' };
        if (nativeOrigins.has(origin)) {
            headers['Access-Control-Allow-Origin'] = origin;
            headers['Access-Control-Allow-Methods'] = 'POST, OPTIONS';
            headers['Access-Control-Allow-Headers'] = 'Authorization, Content-Type';
            headers.Vary = 'Origin';
        }
        const respond = (data, status = 200) => Response.json(data, { status, headers });
        if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
        if (request.method !== 'POST') return respond({ error: 'method_not_allowed' }, 405);

        const token = /^Bearer ([^\s]+)$/i.exec(request.headers.get('authorization') || '')?.[1];
        if (!token) return respond({ error: 'authentication_required' }, 401);
        const supabase = createServerSupabase();
        if (!supabase) return respond({ error: 'database_not_configured' }, 503);

        const { data: auth, error: authError } = await supabase.auth.getUser(token);
        if (authError || !auth.user) return respond({ error: 'authentication_required' }, 401);
        const body = await request.json().catch(() => null);
        const repertoire = body?.action === 'repertoire';
        const valid = repertoire
            ? scaleIdPattern.test(body.setlistId || '') && scaleIdPattern.test(body.revision || '')
            : ['invite', 'decline'].includes(body?.action) && scaleIdPattern.test(body.scaleId || '');
        if (!valid) return respond({ error: 'invalid_scale_request' }, 400);

        try {
            if (repertoire) {
                const setlist = await findRow(supabase, 'setlists', 'id,created_by,playlist_id,is_collaborative,title,name,date,service_time,whatsapp_repertoire_revision', body.setlistId);
                if (!setlist) return respond({ error: 'scale_not_found' }, 404);
                if (!(await canSendInvite(supabase, setlist, auth.user.id))) return respond({ error: 'forbidden' }, 403);
                return await sendRepertoireUpdate(supabase, setlist, body.revision, respond);
            }

            const scale = await findRow(supabase, 'setlist_scales', 'id,setlist_id,user_id,role,status', body.scaleId);
            if (!scale) return respond({ error: 'scale_not_found' }, 404);
            const setlist = await findRow(supabase, 'setlists', 'id,created_by,playlist_id,is_collaborative,title,name,date,service_time', scale.setlist_id);
            if (!setlist) return respond({ error: 'scale_not_found' }, 404);
            const canSend = body.action === 'invite'
                ? await canSendInvite(supabase, setlist, auth.user.id)
                : auth.user.id === scale.user_id;
            if (!canSend) return respond({ error: 'forbidden' }, 403);
            const musician = await findRow(supabase, 'profiles', 'name,full_name,phone,whatsapp', scale.user_id);
            return body.action === 'invite'
                ? await sendInvite(supabase, scale, musician, setlist, respond)
                : await sendDeclineAlert(supabase, scale, musician, setlist, respond);
        } catch (error) {
            console.error('[omni send] Scale operation failed', error.code);
            return respond({ error: 'scale_send_failed' }, 500);
        }
    },
};
