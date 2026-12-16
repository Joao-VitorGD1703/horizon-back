// P4: a IA (/api/gemini/generate) só para Premium, decidido no server.
// Tudo com mocks: nenhuma chamada real ao Supabase nem ao Gemini.
import { describe, it, expect, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../app.js';
import { createFakeSupabase } from './helpers/fakeSupabase.js';
import { premiumFromRow, PREMIUM_REQUIRED } from '../lib/plan.js';

const NOW = new Date('2026-12-16T12:00:00.000Z');
const U = 'aaaaaaaa-0000-4000-8000-000000000001';
const silent = { log: () => {}, warn: () => {}, error: () => {} };

function setup(row, { supabase } = {}) {
    const sb = supabase || createFakeSupabase({
        tables: { users: row ? [{ id: U, ...row }] : [] },
        users: { tk: { id: U, email: 'a@exemplo.com' } },
    });
    const fetchImpl = vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ candidates: [{ content: { parts: [{ text: '### ok' }] } }] }),
    }));
    const app = createApp({ stripe: {}, supabase: sb, fetchImpl, logger: silent, now: () => NOW, env: { GEMINI_API_KEY: 'chave-falsa' } });
    const ask = (body = { userMsg: 'Qual a melhor diária?' }) =>
        request(app).post('/api/gemini/generate').set('Authorization', 'Bearer tk').send(body);
    return { ask, fetchImpl };
}

describe('regra de Premium (igual a is_premium no banco e ao front)', () => {
    it.each([
        ['premium_until no futuro', { premium_until: '2026-12-17T00:00:00Z' }, true],
        ['premium_until no passado', { premium_until: '2026-12-16T11:59:59Z', subscription_status: 'trial' }, false],
        ['status premium sem data', { subscription_status: 'premium' }, true],
        ['trial sem data', { subscription_status: 'trial' }, false],
        ['conta desativada mesmo pagando', { is_active: false, subscription_status: 'premium', premium_until: '2027-06-01T00:00:00Z' }, false],
        ['is_active nulo conta como ativo', { is_active: null, premium_until: '2027-01-01T00:00:00Z' }, true],
        ['data inválida', { premium_until: 'lixo' }, false],
        ['sem linha', null, false],
    ])('%s → %s', (_n, row, expected) => {
        expect(premiumFromRow(row, NOW)).toBe(expected);
    });
});

describe('/api/gemini/generate só para Premium', () => {
    it('grátis (trial vencido) recebe 403 PREMIUM_REQUIRED e a IA não é chamada', async () => {
        const { ask, fetchImpl } = setup({ subscription_status: 'trial', premium_until: '2026-12-01T00:00:00Z' });
        const res = await ask();
        expect(res.status).toBe(403);
        expect(res.body).toEqual({ error: 'Recurso exclusivo do plano Premium.', code: 'PREMIUM_REQUIRED' });
        expect(res.body).toEqual(PREMIUM_REQUIRED);
        expect(fetchImpl).not.toHaveBeenCalled();
    });

    it('usuário sem linha em public.users recebe 403', async () => {
        const { ask, fetchImpl } = setup(null);
        expect((await ask()).status).toBe(403);
        expect(fetchImpl).not.toHaveBeenCalled();
    });

    it('conta desativada recebe 403 mesmo com Premium pago', async () => {
        const { ask } = setup({ is_active: false, subscription_status: 'premium', premium_until: '2027-06-01T00:00:00Z' });
        expect((await ask()).status).toBe(403);
    });

    it('Premium recebe a resposta (fetch simulado)', async () => {
        const { ask, fetchImpl } = setup({ subscription_status: 'trial', premium_until: '2027-01-16T00:00:00Z' });
        const res = await ask();
        expect(res.status).toBe(200);
        expect(res.body.text).toBe('### ok');
        expect(fetchImpl).toHaveBeenCalledTimes(1);
    });

    it('cancelado mas ainda no período pago continua com acesso', async () => {
        const { ask } = setup({ subscription_status: 'trial', cancel_at_period_end: true, premium_until: '2026-12-20T00:00:00Z' });
        expect((await ask()).status).toBe(200);
    });

    it('sem login continua 401 (antes de olhar o plano)', async () => {
        const sb = createFakeSupabase({ tables: { users: [{ id: U, subscription_status: 'premium' }] } });
        const spy = vi.spyOn(sb, 'from');
        const app = createApp({ stripe: {}, supabase: sb, fetchImpl: vi.fn(), logger: silent, env: {} });
        const res = await request(app).post('/api/gemini/generate').send({ userMsg: 'oi' });
        expect(res.status).toBe(401);
        expect(spy).not.toHaveBeenCalled();
    });

    it('erro ao ler o plano responde 500 sem chamar a IA', async () => {
        const sb = createFakeSupabase({ users: { tk: { id: U } } });
        sb.from = () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: { message: 'db fora' } }) }) }) });
        const { ask, fetchImpl } = setup(null, { supabase: sb });
        const res = await ask();
        expect(res.status).toBe(500);
        expect(res.body.code).toBeUndefined();
        expect(fetchImpl).not.toHaveBeenCalled();
    });
});
