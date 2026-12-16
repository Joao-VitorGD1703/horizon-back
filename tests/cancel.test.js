// Cancelamento agendado no Stripe (pendência 2). Stripe simulado; nenhuma chamada real.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../app.js';
import { createFakeSupabase } from './helpers/fakeSupabase.js';

const silent = { log: () => {}, warn: () => {}, error: () => {} };
const U = 'user-1';
const TOKEN = 'tok';
const T = (iso) => Math.floor(Date.parse(iso) / 1000);
const END = T('2027-01-20T00:00:00Z');

let supabase, stripe, app, subs;

const user = () => supabase.db.users.find((u) => u.id === U);
const cancel = (body = {}) => request(app)
    .post('/api/stripe/cancel-subscription')
    .set('Authorization', `Bearer ${TOKEN}`)
    .send(body);

function sub(over = {}) {
    return { id: 'sub_1', status: 'active', customer: 'cus_1', cancel_at_period_end: false,
        metadata: { userId: U }, items: { data: [{ current_period_end: END }] }, ...over };
}

function stripeMock() {
    return {
        subscriptions: {
            retrieve: vi.fn(async (id) => {
                const s = subs[id];
                if (!s) throw Object.assign(new Error('No such subscription'), { code: 'resource_missing' });
                return { ...s };
            }),
            list: vi.fn(async ({ customer }) => ({ data: Object.values(subs).filter((s) => s.customer === customer) })),
            update: vi.fn(async (id, params) => {
                subs[id] = { ...subs[id], ...params };
                return { ...subs[id] };
            }),
        },
        checkout: { sessions: { create: vi.fn() } },
        webhooks: { constructEvent: vi.fn() },
    };
}

beforeEach(() => {
    subs = { sub_1: sub() };
    supabase = createFakeSupabase({
        tables: { users: [{ id: U, subscription_status: 'premium', premium_until: '2027-01-16T00:00:00.000Z',
            cancel_at_period_end: false, stripe_subscription_id: 'sub_1', stripe_customer_id: 'cus_1', is_active: true }] },
        users: { [TOKEN]: { id: U, email: 'u@teste.local' } },
    });
    stripe = stripeMock();
    app = createApp({ stripe, supabase, env: {}, logger: silent });
});

describe('POST /api/stripe/cancel-subscription', () => {
    it('agenda no Stripe e depois marca no banco, mantendo o acesso até o fim do período', async () => {
        const res = await cancel();
        expect(res.status).toBe(200);
        expect(stripe.subscriptions.update).toHaveBeenCalledTimes(1);
        expect(stripe.subscriptions.update).toHaveBeenCalledWith('sub_1', { cancel_at_period_end: true });
        expect(user().cancel_at_period_end).toBe(true);
        expect(user().subscription_status).toBe('premium');
        expect(user().premium_until).toBe('2027-01-20T00:00:00.000Z'); // segue o período do Stripe
        expect(res.body).toMatchObject({ cancel_at_period_end: true, subscription_ends_at: '2027-01-20T00:00:00.000Z' });
    });

    it('ignora subscriptionId e userId do corpo', async () => {
        subs.sub_outro = sub({ id: 'sub_outro', customer: 'cus_outro', metadata: { userId: 'outra' } });
        const res = await cancel({ subscriptionId: 'sub_outro', userId: 'outra' });
        expect(res.status).toBe(200);
        expect(stripe.subscriptions.update).toHaveBeenCalledWith('sub_1', { cancel_at_period_end: true });
        expect(subs.sub_outro.cancel_at_period_end).toBe(false);
    });

    it('repetir não chama o update de novo (já agendado)', async () => {
        await cancel();
        const res = await cancel();
        expect(res.status).toBe(200);
        expect(stripe.subscriptions.update).toHaveBeenCalledTimes(1);
        expect(user().cancel_at_period_end).toBe(true);
    });

    it('falha no Stripe => 502 e o banco NÃO é marcado', async () => {
        stripe.subscriptions.update.mockRejectedValueOnce(new Error('api down'));
        const res = await cancel();
        expect(res.status).toBe(502);
        expect(res.body.code).toBe('STRIPE_ERROR');
        expect(user().cancel_at_period_end).toBe(false);
    });

    it('sem stripe_subscription_id, acha a assinatura ativa pelo customer do usuário', async () => {
        user().stripe_subscription_id = null;
        const res = await cancel();
        expect(res.status).toBe(200);
        expect(stripe.subscriptions.list).toHaveBeenCalledWith({ customer: 'cus_1', status: 'all', limit: 10 });
        expect(user().stripe_subscription_id).toBe('sub_1');
    });

    it('assinatura salva já encerrada, mas existe outra ativa do mesmo customer => cancela a ativa', async () => {
        subs.sub_1.status = 'canceled';
        subs.sub_2 = sub({ id: 'sub_2' });
        const res = await cancel();
        expect(res.status).toBe(200);
        expect(stripe.subscriptions.update).toHaveBeenCalledWith('sub_2', { cancel_at_period_end: true });
        expect(user().stripe_subscription_id).toBe('sub_2');
    });

    it('sem assinatura no Stripe (ex.: Premium dado à mão) => 409 NO_SUBSCRIPTION, banco intacto', async () => {
        Object.assign(user(), { stripe_subscription_id: null, stripe_customer_id: null });
        const res = await cancel();
        expect(res.status).toBe(409);
        expect(res.body).toEqual({ error: 'Nenhuma assinatura ativa encontrada para cancelar.', code: 'NO_SUBSCRIPTION' });
        expect(stripe.subscriptions.update).not.toHaveBeenCalled();
        expect(user().cancel_at_period_end).toBe(false);
    });

    it('assinatura id inexistente no Stripe e sem customer => 409', async () => {
        Object.assign(user(), { stripe_subscription_id: 'sub_sumiu', stripe_customer_id: null });
        const res = await cancel();
        expect(res.status).toBe(409);
        expect(stripe.subscriptions.update).not.toHaveBeenCalled();
    });

    it('assinatura de outro usuário (metadata diferente) => recusa sem chamar o update', async () => {
        subs.sub_1.metadata = { userId: 'outra' };
        const res = await cancel();
        expect(res.status).toBe(409);
        expect(stripe.subscriptions.update).not.toHaveBeenCalled();
        expect(user().cancel_at_period_end).toBe(false);
    });

    it('erro de rede ao ler a assinatura => 502, sem update', async () => {
        stripe.subscriptions.retrieve.mockRejectedValueOnce(new Error('timeout'));
        const res = await cancel();
        expect(res.status).toBe(502);
        expect(stripe.subscriptions.update).not.toHaveBeenCalled();
    });

    it('não encurta premium_until se o banco já tiver data maior', async () => {
        user().premium_until = '2027-02-01T00:00:00.000Z';
        const res = await cancel();
        expect(res.status).toBe(200);
        expect(user().premium_until).toBe('2027-02-01T00:00:00.000Z');
        expect(res.body.subscription_ends_at).toBe('2027-02-01T00:00:00.000Z');
    });

    it('sem token => 401 e nada no Stripe', async () => {
        const res = await request(app).post('/api/stripe/cancel-subscription').send({});
        expect(res.status).toBe(401);
        expect(stripe.subscriptions.retrieve).not.toHaveBeenCalled();
    });
});
