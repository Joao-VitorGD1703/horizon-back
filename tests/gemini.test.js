// IA: novas tentativas e modelo reserva quando o Google responde 503 "high demand".
// Tudo com fetch simulado: nenhuma chamada real ao Gemini.
import { describe, it, expect, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../app.js';
import { createFakeSupabase } from './helpers/fakeSupabase.js';
import { generateWithRetry, extractText, GEMINI_PRIMARY_MODEL, GEMINI_FALLBACK_MODEL } from '../lib/gemini.js';

const NOW = new Date('2026-12-22T12:00:00.000Z');
const U = 'aaaaaaaa-0000-4000-8000-000000000001';
const KEY = 'chave-falsa-123';
const silent = { log: () => {}, warn: () => {}, error: () => {} };

const ok = (text = '### ok') => ({
    ok: true,
    status: 200,
    json: async () => ({ candidates: [{ content: { parts: [{ text }] } }] }),
});
const fail = (status, message = 'This model is currently experiencing high demand.') => ({
    ok: false,
    status,
    json: async () => ({ error: { code: status, message, status: 'UNAVAILABLE' } }),
});

/** fetch que devolve as respostas em ordem (a última se repete). */
function scripted(...responses) {
    let i = 0;
    return vi.fn(async () => {
        const r = responses[Math.min(i++, responses.length - 1)];
        if (r instanceof Error) throw r;
        return r;
    });
}

function setup(fetchImpl) {
    const sb = createFakeSupabase({
        tables: { users: [{ id: U, subscription_status: 'premium', premium_until: '2027-06-01T00:00:00Z' }] },
        users: { tk: { id: U, email: 'a@exemplo.com' } },
    });
    const sleep = vi.fn(async () => {});
    const app = createApp({ stripe: {}, supabase: sb, fetchImpl, sleep, logger: silent, now: () => NOW, env: { GEMINI_API_KEY: KEY } });
    const ask = () => request(app).post('/api/gemini/generate').set('Authorization', 'Bearer tk').send({ userMsg: 'Qual a melhor diária?' });
    return { ask, sleep };
}

const modelOf = (call) => call[0].match(/models\/([^:]+):/)[1];

describe('/api/gemini/generate com novas tentativas', () => {
    it('503 uma vez e depois responde: usuário recebe a resposta, mesmo modelo', async () => {
        const fetchImpl = scripted(fail(503), ok('### depois do 503'));
        const { ask, sleep } = setup(fetchImpl);
        const res = await ask();
        expect(res.status).toBe(200);
        expect(res.body.text).toBe('### depois do 503');
        expect(fetchImpl).toHaveBeenCalledTimes(2);
        expect(fetchImpl.mock.calls.map(modelOf)).toEqual([GEMINI_PRIMARY_MODEL, GEMINI_PRIMARY_MODEL]);
        expect(sleep).toHaveBeenCalledWith(1000);
    });

    it('principal segue em 503: espera 1s e 2s e responde com o modelo reserva', async () => {
        const fetchImpl = scripted(fail(503), fail(503), fail(503), ok('### reserva'));
        const { ask, sleep } = setup(fetchImpl);
        const res = await ask();
        expect(res.status).toBe(200);
        expect(res.body.text).toBe('### reserva');
        expect(fetchImpl.mock.calls.map(modelOf)).toEqual([
            GEMINI_PRIMARY_MODEL, GEMINI_PRIMARY_MODEL, GEMINI_PRIMARY_MODEL, GEMINI_FALLBACK_MODEL,
        ]);
        expect(GEMINI_FALLBACK_MODEL).toBe('gemini-3.6-flash');
        expect(sleep.mock.calls.map((c) => c[0])).toEqual([1000, 2000]);
    });

    it('429 e falha de rede também contam como passageiros', async () => {
        const fetchImpl = scripted(fail(429), new TypeError('fetch failed'), ok());
        const { ask } = setup(fetchImpl);
        const res = await ask();
        expect(res.status).toBe(200);
        expect(fetchImpl).toHaveBeenCalledTimes(3);
    });

    it('tudo sobrecarregado: 503 com mensagem amigável e sem detalhes do Google', async () => {
        const fetchImpl = scripted(fail(503));
        const { ask } = setup(fetchImpl);
        const res = await ask();
        expect(res.status).toBe(503);
        expect(res.body).toEqual({ error: 'A IA está com muita procura agora. Tente novamente em instantes.', code: 'AI_BUSY' });
        expect(fetchImpl).toHaveBeenCalledTimes(5); // 3 no principal + 2 na reserva
        expect(fetchImpl.mock.calls.slice(3).map(modelOf)).toEqual([GEMINI_FALLBACK_MODEL, GEMINI_FALLBACK_MODEL]);
    });

    it('400 (pedido inválido) não tenta de novo e vira 502 genérico', async () => {
        const fetchImpl = scripted(fail(400, 'Invalid JSON payload'));
        const { ask, sleep } = setup(fetchImpl);
        const res = await ask();
        expect(res.status).toBe(502);
        expect(res.body.code).toBe('AI_ERROR');
        expect(JSON.stringify(res.body)).not.toContain('Invalid JSON payload');
        expect(fetchImpl).toHaveBeenCalledTimes(1);
        expect(sleep).not.toHaveBeenCalled();
    });

    it('chave do Google recusada (403) não vira 403 para o front', async () => {
        const fetchImpl = scripted(fail(403, 'API key not valid'));
        const { ask } = setup(fetchImpl);
        const res = await ask();
        expect(res.status).toBe(502);
        expect(fetchImpl).toHaveBeenCalledTimes(1);
    });

    it('modelo principal some (404): pula direto para a reserva', async () => {
        const fetchImpl = scripted(fail(404, 'models/gemini-2.5-flash is not found'), ok('### reserva'));
        const { ask, sleep } = setup(fetchImpl);
        const res = await ask();
        expect(res.status).toBe(200);
        expect(fetchImpl.mock.calls.map(modelOf)).toEqual([GEMINI_PRIMARY_MODEL, GEMINI_FALLBACK_MODEL]);
        expect(sleep).not.toHaveBeenCalled();
    });

    it('a chave vai no cabeçalho, nunca no endereço', async () => {
        const fetchImpl = scripted(ok());
        const { ask } = setup(fetchImpl);
        await ask();
        const [url, init] = fetchImpl.mock.calls[0];
        expect(url).not.toContain(KEY);
        expect(url).not.toContain('key=');
        expect(init.headers['x-goog-api-key']).toBe(KEY);
    });

    it('timeout continua 504 e não tenta de novo', async () => {
        const abort = Object.assign(new Error('aborted'), { name: 'AbortError' });
        const fetchImpl = scripted(abort, ok());
        const { ask } = setup(fetchImpl);
        const res = await ask();
        expect(res.status).toBe(504);
        expect(fetchImpl).toHaveBeenCalledTimes(1);
    });
});

describe('generateWithRetry respeita o prazo total', () => {
    it('sem tempo para outra tentativa: para e devolve "busy"', async () => {
        let t = 0;
        const clock = () => t;
        const fetchImpl = vi.fn(async () => { t += 22000; return fail(503); });
        const result = await generateWithRetry({ fetchImpl, apiKey: KEY, payload: {}, logger: silent, sleep: async () => {}, clock, timeoutMs: 25000 });
        expect(result).toMatchObject({ ok: false, reason: 'busy', attempts: 1 });
        expect(fetchImpl).toHaveBeenCalledTimes(1);
    });
});

describe('extractText', () => {
    it('junta as partes de texto e ignora "pensamento"', () => {
        const data = { candidates: [{ content: { parts: [{ text: 'pensando', thought: true }, { text: '### A' }, { text: ' B' }] } }] };
        expect(extractText(data)).toBe('### A B');
        expect(extractText({})).toBe('');
    });
});
