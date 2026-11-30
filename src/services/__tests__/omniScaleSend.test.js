// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const scaleId = '0dd92999-fb26-4a25-b053-cb9281fe0608';
const ownerId = 'leader';
const setlistId = 'eeef933a-a75a-4cec-bb9a-3e80a353fcf1';
const revision = 'f3c584b8-28d0-4972-a577-f90dc107934b';
const request = (token = 'leader-token') => new Request('https://test.invalid/api/scale-whatsapp', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ scaleId, action: 'invite', phone: '5511555555555' }),
});

async function runSend(options = {}) {
    const { default: endpoint } = await import('../../../api/scale-whatsapp.js');
    const sends = [];
    const updates = [];
    vi.stubGlobal('fetch', async (url, req = {}) => {
        const { hostname, pathname } = new URL(url);
        if (hostname === 'api.omni.z-api.io') {
            sends.push({ url, authorization: new Headers(req.headers).get('authorization'), body: JSON.parse(req.body) });
            return Response.json({ messageId: 'invitation-message' });
        }
        if (pathname === '/auth/v1/user') return Response.json({ id: options.actor || ownerId });
        if (pathname === '/rest/v1/setlist_scales' && req.method === 'PATCH') {
            updates.push(JSON.parse(req.body));
            return Response.json(options.alreadyClaimed ? null : { id: scaleId });
        }
        if (pathname === '/rest/v1/setlist_scales' && options.change) {
            expect(new URL(url).searchParams.get('status')).toBe('eq.CONFIRMED');
            return Response.json([{ id: scaleId, user_id: 'musician', whatsapp_omni_repertoire_revision: null }]);
        }
        if (pathname === '/rest/v1/setlist_scales') {
            return Response.json({ id: scaleId, user_id: 'musician', status: 'PENDING', setlist_id: 'setlist', role: 'Vocal' });
        }
        if (pathname === '/rest/v1/setlists') {
            return Response.json({ id: setlistId, created_by: ownerId, name: 'Culto', whatsapp_repertoire_revision: revision, date: '2026-11-26', service_time: '19:00:00' });
        }
        if (pathname === '/rest/v1/profiles') {
            return Response.json({ name: 'Músico Teste', whatsapp: options.phone || '(49) 99999-0000' });
        }
        if (pathname === '/rest/v1/setlist_items') return Response.json(options.songs || []);
        throw new Error('Unexpected request: ' + pathname);
    });
    const eventRequest = options.change
        ? new Request('https://test.invalid/api/scale-whatsapp', {
            method: 'POST',
            headers: { Authorization: 'Bearer leader-token', 'Content-Type': 'application/json' },
            body: JSON.stringify({ setlistId, revision: options.revision || revision, action: 'repertoire' }),
        })
        : request();
    return { response: await endpoint.fetch(eventRequest), sends, updates };
}

describe('envio de escala pelo Omni', () => {
    beforeEach(() => {
        vi.stubEnv('OMNI_CHANNEL_ID', 'test-channel');
        vi.stubEnv('OMNI_SECRET_KEY', 'fake-omni-key');
        vi.stubEnv('OMNI_SCALE_TEMPLATE', '');
        vi.stubEnv('OMNI_SCALE_REPERTOIRE_TEMPLATE', '');
        vi.stubEnv('OMNI_SETLIST_UPDATE_TEMPLATE', '');
        vi.stubEnv('OMNI_REPERTOIRE_CONTINUATION_TEMPLATE', '');
        vi.stubEnv('VITE_SUPABASE_URL', 'https://supabase.test');
        vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'fake-server-key');
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
    });

    it('usa o telefone do cadastro e inclui botões vinculados à escala', async () => {
        const { response, sends, updates } = await runSend();
        expect(response.status).toBe(200);
        expect(sends).toHaveLength(1);
        expect(sends[0]).toMatchObject({
            url: 'https://api.omni.z-api.io/v1/channels/test-channel/messages',
            authorization: 'Bearer fake-omni-key',
            body: {
                recipient: { identifier: '5549999990000' },
                content: {
                    type: 'INTERACTIVE_BUTTON',
                    attachments: [
                        { id: 'scale_confirm:' + scaleId, title: 'Confirmar presença' },
                        { id: 'scale_decline:' + scaleId, title: 'Não poderei tocar' },
                    ],
                },
            },
        });
        expect(updates).toContainEqual(expect.objectContaining({ whatsapp_omni_message_id: 'invitation-message' }));
    });

    it('bloqueia o envio por um usuário sem permissão na escala', async () => {
        const { response, sends } = await runSend({ actor: 'stranger' });
        expect(response.status).toBe(403);
        expect(sends).toHaveLength(0);
    });

    it('não reenvia um convite que já está sendo processado', async () => {
        const { response, sends } = await runSend({ alreadyClaimed: true });
        expect(response.status).toBe(200);
        expect(sends).toHaveLength(0);
    });

    it('acrescenta o nono dígito para um celular cadastrado no formato antigo', async () => {
        const { response, sends } = await runSend({ phone: '554499990000' });
        expect(response.status).toBe(200);
        expect(sends[0].body.recipient.identifier).toBe('5544999990000');
    });

    it('envia um template aprovado quando configurado', async () => {
        vi.stubEnv('OMNI_SCALE_TEMPLATE', 'louvorplay_confirmacao_escala');
        const { response, sends } = await runSend();
        expect(response.status).toBe(200);
        expect(sends[0].body.content).toMatchObject({
            type: 'TEMPLATE',
            attachments: [{
                template: {
                    name: 'louvorplay_confirmacao_escala',
                    language: { code: 'pt_BR', policy: 'deterministic' },
                    components: [
                        { type: 'body', parameters: [{ type: 'text', text: 'Músico Teste' }, { type: 'text', text: 'Culto' }, { type: 'text', text: 'quinta-feira, 26/11 às 19:00' }, { type: 'text', text: 'Vocal' }] },
                        { type: 'button', sub_type: 'quick_reply', index: '0', parameters: [{ type: 'payload', payload: 'scale_confirm:' + scaleId }] },
                        { type: 'button', sub_type: 'quick_reply', index: '1', parameters: [{ type: 'payload', payload: 'scale_decline:' + scaleId }] },
                    ],
                },
            }],
        });
    });
    it('inclui o repertório numerado em seu modelo com os dois botões', async () => {
        vi.stubEnv('OMNI_SCALE_TEMPLATE', 'louvorplay_confirmacao_escala');
        vi.stubEnv('OMNI_SCALE_REPERTOIRE_TEMPLATE', 'louvorplay_confirmacao_escala_v2');
        const { response, sends } = await runSend({ songs: [
            { song: { title: "Tu és\nSanto", artist: 'Ronaldo Bezerra' } },
            { song: { title: 'Ousado Amor', artist: 'Isaías Saad' } },
        ] });
        expect(response.status).toBe(200);
        const template = sends[0].body.content.attachments[0].template;
        expect(template.name).toBe('louvorplay_confirmacao_escala_v2');
        expect(template.components[0].parameters.at(-1).text)
            .toBe('1. Tu és Santo (Ronaldo Bezerra) • 2. Ousado Amor (Isaías Saad)');
        expect(template.components.slice(1).map(button => button.parameters[0].payload))
            .toEqual(['scale_confirm:' + scaleId, 'scale_decline:' + scaleId]);
    });

    it('mantém a lista inteira em partes quando ela é longa', async () => {
        vi.stubEnv('OMNI_SCALE_REPERTOIRE_TEMPLATE', 'louvorplay_confirmacao_escala_v2');
        vi.stubEnv('OMNI_REPERTOIRE_CONTINUATION_TEMPLATE', 'louvorplay_repertorio_continuacao');
        const songs = Array.from({ length: 65 }, (_, index) => ({ song: {
            title: 'Música número ' + (index + 1),
            artist: 'Artista do repertório de teste',
        } }));
        const { response, sends } = await runSend({ songs });
        expect(response.status).toBe(200);
        expect(sends.length).toBeGreaterThan(1);
        const templates = sends.map(send => send.body.content.attachments[0].template);
        expect(templates.slice(1).every(template => template.name === 'louvorplay_repertorio_continuacao')).toBe(true);
        expect(templates.map(template => template.components[0].parameters.at(-1).text).join(' • '))
            .toBe(songs.map(({ song }, index) => (index + 1) + '. ' + song.title + ' (' + song.artist + ')').join(' • '));
    });

    it('avisa os confirmados com um modelo sem botões e registra a revisão', async () => {
        vi.stubEnv('OMNI_SETLIST_UPDATE_TEMPLATE', 'louvorplay_setlist_alterada');
        const { response, sends, updates } = await runSend({ change: true, songs: [
            { song: { title: 'Música nova' } },
        ] });
        expect(response.status).toBe(200);
        expect(sends).toHaveLength(1);
        const template = sends[0].body.content.attachments[0].template;
        expect(template.name).toBe('louvorplay_setlist_alterada');
        expect(template.components).toHaveLength(1);
        expect(template.components[0].parameters.at(-1).text).toBe('1. Música nova');
        expect(updates).toEqual([{ whatsapp_omni_repertoire_revision: revision }]);
    });

    it('suprime revisões antigas, envios duplicados e pedidos sem permissão', async () => {
        vi.stubEnv('OMNI_SETLIST_UPDATE_TEMPLATE', 'louvorplay_setlist_alterada');
        const stale = await runSend({ change: true, revision: setlistId });
        expect(stale.response.status).toBe(200);
        expect(stale.sends).toHaveLength(0);

        const repeated = await runSend({ change: true, alreadyClaimed: true });
        expect(repeated.response.status).toBe(200);
        expect(repeated.sends).toHaveLength(0);

        const unauthorized = await runSend({ change: true, actor: 'stranger' });
        expect(unauthorized.response.status).toBe(403);
        expect(unauthorized.sends).toHaveLength(0);
    });
});
