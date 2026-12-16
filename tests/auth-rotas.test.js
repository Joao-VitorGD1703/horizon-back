// Testes da T-R1: login obrigatório nas rotas do server.
// Tudo com mocks: nenhuma chamada real ao Supabase, ao Stripe ou ao Gemini.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../app.js';

const VALID_TOKEN = 'token-valido';
const TOKEN_USER = { id: 'user-do-token', email: 'dono@exemplo.com' };
const OTHER_USER_ID = 'user-de-outra-pessoa';
const ORIGIN = 'http://localhost:5173';

function makeSupabaseMock() {
    const calls = { select: [], update: [] };

    const from = vi.fn((table) => ({
        select: (cols) => ({
            eq: (col, val) => ({
                single: async () => {
                    calls.select.push({ table, cols, col, val });
                    return { data: { premium_until: '2027-01-31T00:00:00.000Z' }, error: null };
                },
                maybeSingle: async () => {
                    calls.select.push({ table, cols, col, val });
                    return { data: { premium_until: '2027-01-31T00:00:00.000Z', stripe_subscription_id: 'sub_do_token', stripe_customer_id: 'cus_do_token' }, error: null };
                },
            }),
        }),
        update: (values) => ({
            eq: async (col, val) => {
                calls.update.push({ table, values, col, val });
                return { error: null };
            },
        }),
    }));

    const getUser = vi.fn(async (token) => {
        if (token === VALID_TOKEN) return { data: { user: TOKEN_USER }, error: null };
        return { data: { user: null }, error: { message: 'invalid JWT', status: 401 } };
    });

    return { auth: { getUser }, from, calls };
}

function makeStripeMock() {
    return {
        checkout: {
            sessions: {
                create: vi.fn(async () => ({ url: 'https://checkout.stripe.test/sessao-falsa' })),
            },
        },
        subscriptions: {
            retrieve: vi.fn(async (id) => ({ id, status: 'active', customer: 'cus_do_token', cancel_at_period_end: false, metadata: { userId: TOKEN_USER.id } })),
            update: vi.fn(async (id, params) => ({ id, status: 'active', customer: 'cus_do_token', ...params, items: { data: [{ current_period_end: 1801353600 }] } })),
            list: vi.fn(async () => ({ data: [] })),
        },
        webhooks: {
            constructEvent: vi.fn((body, signature) => {
                if (signature !== 'assinatura-ok') throw new Error('No signatures found matching the expected signature');
                return JSON.parse(Buffer.from(body).toString('utf8'));
            }),
        },
    };
}

function makeFetchMock() {
    return vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ candidates: [{ content: { parts: [{ text: '### Resposta falsa' }] } }] }),
    }));
}

const silentLogger = { log: () => {}, warn: () => {}, error: () => {} };

const PROTECTED = [
    { path: '/api/stripe/cancel-subscription', body: { userId: OTHER_USER_ID } },
    { path: '/api/stripe/create-checkout-session', body: { userId: OTHER_USER_ID } },
    { path: '/api/gemini/generate', body: { userId: OTHER_USER_ID, userMsg: 'Qual a melhor diária?' } },
];

let supabase, stripe, fetchImpl, app;

beforeEach(() => {
    supabase = makeSupabaseMock();
    stripe = makeStripeMock();
    fetchImpl = makeFetchMock();
    app = createApp({
        stripe,
        supabase,
        fetchImpl,
        logger: silentLogger,
        now: () => new Date('2026-12-16T12:00:00.000Z'), // relógio fixo: o mock tem premium_until 2027-01-31
        env: {
            PRICE: 'price_teste',
            FRONTEND_URL: 'http://localhost:5173',
            GEMINI_API_KEY: 'chave-falsa',
            STRIPE_WEBHOOK_SECRET: 'whsec_falso',
        },
    });
});

describe.each(PROTECTED)('rota protegida $path', ({ path, body }) => {
    it('sem token responde 401 e não chama nada', async () => {
        const res = await request(app).post(path).set('Origin', ORIGIN).send(body);

        expect(res.status).toBe(401);
        expect(res.body.error).toBeTruthy();
        expect(supabase.auth.getUser).not.toHaveBeenCalled();
        expect(supabase.from).not.toHaveBeenCalled();
        expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
        expect(fetchImpl).not.toHaveBeenCalled();
    });

    it('401 sai com os cabeçalhos de CORS (o navegador consegue ler o erro)', async () => {
        const res = await request(app).post(path).set('Origin', ORIGIN).send(body);

        expect(res.status).toBe(401);
        expect(res.headers['access-control-allow-origin']).toBe(ORIGIN);
        expect(res.headers['access-control-allow-credentials']).toBe('true');
    });

    it('cabeçalho Authorization sem "Bearer" responde 401', async () => {
        const res = await request(app).post(path).set('Authorization', VALID_TOKEN).send(body);

        expect(res.status).toBe(401);
        expect(supabase.auth.getUser).not.toHaveBeenCalled();
    });

    it('token inválido responde 401 e não chama Stripe, banco nem IA', async () => {
        const res = await request(app)
            .post(path)
            .set('Origin', ORIGIN)
            .set('Authorization', 'Bearer token-falso')
            .send(body);

        expect(res.status).toBe(401);
        expect(supabase.auth.getUser).toHaveBeenCalledWith('token-falso');
        expect(supabase.from).not.toHaveBeenCalled();
        expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
        expect(fetchImpl).not.toHaveBeenCalled();
    });

    it('falha ao falar com o Supabase Auth responde 503 e não libera a rota', async () => {
        supabase.auth.getUser.mockRejectedValueOnce(new Error('fetch failed'));

        const res = await request(app).post(path).set('Authorization', `Bearer ${VALID_TOKEN}`).send(body);

        expect(res.status).toBe(503);
        expect(supabase.from).not.toHaveBeenCalled();
        expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
        expect(fetchImpl).not.toHaveBeenCalled();
    });
});

describe('token válido usa o id do token e ignora o userId do corpo', () => {
    it('cancel-subscription marca o cancelamento só do dono do token', async () => {
        const res = await request(app)
            .post('/api/stripe/cancel-subscription')
            .set('Authorization', `Bearer ${VALID_TOKEN}`)
            .send({ userId: OTHER_USER_ID });

        expect(res.status).toBe(200);
        expect(res.body.cancel_at_period_end).toBe(true);
        expect(supabase.calls.select).toEqual([
            { table: 'users', cols: 'premium_until, stripe_subscription_id, stripe_customer_id', col: 'id', val: TOKEN_USER.id },
        ]);
        expect(stripe.subscriptions.update).toHaveBeenCalledWith('sub_do_token', { cancel_at_period_end: true });
        expect(supabase.calls.update).toEqual([
            { table: 'users', values: { cancel_at_period_end: true, stripe_subscription_id: 'sub_do_token' }, col: 'id', val: TOKEN_USER.id },
        ]);
        const ids = [...supabase.calls.select, ...supabase.calls.update].map((c) => c.val);
        expect(ids).not.toContain(OTHER_USER_ID);
    });

    it('create-checkout-session grava o id do token no metadata do Stripe', async () => {
        const res = await request(app)
            .post('/api/stripe/create-checkout-session')
            .set('Authorization', `Bearer ${VALID_TOKEN}`)
            .send({ userId: OTHER_USER_ID });

        expect(res.status).toBe(200);
        expect(res.body.url).toBe('https://checkout.stripe.test/sessao-falsa');
        expect(stripe.checkout.sessions.create).toHaveBeenCalledTimes(1);
        const args = stripe.checkout.sessions.create.mock.calls[0][0];
        expect(args.metadata).toEqual({ userId: TOKEN_USER.id });
    });

    it('create-checkout-session funciona sem userId no corpo', async () => {
        const res = await request(app)
            .post('/api/stripe/create-checkout-session')
            .set('Authorization', `Bearer ${VALID_TOKEN}`)
            .send({});

        expect(res.status).toBe(200);
        expect(stripe.checkout.sessions.create.mock.calls[0][0].metadata).toEqual({ userId: TOKEN_USER.id });
    });

    it('gemini/generate responde com login e usa o fetch mockado (sem gastar IA real)', async () => {
        const res = await request(app)
            .post('/api/gemini/generate')
            .set('Authorization', `Bearer ${VALID_TOKEN}`)
            .send({ userId: OTHER_USER_ID, userMsg: 'Qual a melhor diária?', datasetContext: [{ datas: '2026-03-01' }] });

        expect(res.status).toBe(200);
        expect(res.body.text).toBe('### Resposta falsa');
        expect(fetchImpl).toHaveBeenCalledTimes(1);
    });

    it('gemini/generate com login mas sem userMsg continua respondendo 400', async () => {
        const res = await request(app)
            .post('/api/gemini/generate')
            .set('Authorization', `Bearer ${VALID_TOKEN}`)
            .send({});

        expect(res.status).toBe(400);
        expect(fetchImpl).not.toHaveBeenCalled();
    });
});

describe('webhook do Stripe continua sem login', () => {
    const evento = {
        type: 'checkout.session.completed',
        data: { object: { metadata: { userId: 'user-do-metadata' } } },
    };

    it('aceita sem token quando a assinatura confere e atualiza o usuário do metadata', async () => {
        const res = await request(app)
            .post('/api/stripe/webhook')
            .set('Content-Type', 'application/json')
            .set('stripe-signature', 'assinatura-ok')
            .send(JSON.stringify(evento));

        expect(res.status).toBe(200);
        expect(supabase.auth.getUser).not.toHaveBeenCalled();
        expect(stripe.webhooks.constructEvent).toHaveBeenCalledTimes(1);
        // corpo cru (Buffer) chega ao constructEvent: a ordem do express.raw foi mantida
        expect(Buffer.isBuffer(stripe.webhooks.constructEvent.mock.calls[0][0])).toBe(true);
        expect(supabase.calls.update).toHaveLength(1);
        expect(supabase.calls.update[0].val).toBe('user-do-metadata');
        expect(supabase.calls.update[0].values.subscription_status).toBe('premium');
    });

    it('recusa com 400 quando a assinatura não confere', async () => {
        const res = await request(app)
            .post('/api/stripe/webhook')
            .set('Content-Type', 'application/json')
            .set('stripe-signature', 'assinatura-errada')
            .send(JSON.stringify(evento));

        expect(res.status).toBe(400);
        expect(supabase.calls.update).toHaveLength(0);
    });
});

describe('rotas abertas e CORS', () => {
    it('/health segue aberto', async () => {
        const res = await request(app).get('/health');
        expect(res.status).toBe(200);
    });

    it('preflight OPTIONS libera o cabeçalho Authorization', async () => {
        const res = await request(app)
            .options('/api/gemini/generate')
            .set('Origin', ORIGIN)
            .set('Access-Control-Request-Method', 'POST')
            .set('Access-Control-Request-Headers', 'authorization,content-type');

        expect(res.status).toBeLessThan(300);
        expect(res.headers['access-control-allow-headers']).toMatch(/Authorization/i);
        expect(res.headers['access-control-allow-origin']).toBe(ORIGIN);
    });
});
