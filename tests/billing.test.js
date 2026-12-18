// P3: assinatura segue o período pago no Stripe. Eventos simulados, sem Stripe real.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../app.js';
import { createFakeSupabase } from './helpers/fakeSupabase.js';
import { invoicePeriodEnd, invoiceSubscriptionId, subscriptionPeriodEnd } from '../lib/billing.js';

const silent = { log: () => {}, warn: () => {}, error: () => {} };
const U = 'user-1';
const T = (iso) => Math.floor(Date.parse(iso) / 1000);
const FEB = T('2027-02-16T00:00:00Z');
const MAR = T('2027-03-16T00:00:00Z');

let supabase, stripe, app;

function stripeMock() {
    return {
        checkout: { sessions: { create: vi.fn(async () => ({ url: 'https://x' })) } },
        subscriptions: {
            retrieve: vi.fn(async (id) => ({ id, items: { data: [{ current_period_end: FEB }] } })),
        },
        webhooks: { constructEvent: vi.fn((body) => JSON.parse(Buffer.from(body).toString('utf8'))) },
    };
}

const send = (event) => request(app)
    .post('/api/stripe/webhook')
    .set('Content-Type', 'application/json')
    .set('stripe-signature', 'ok')
    .send(JSON.stringify(event));

const user = () => supabase.db.users.find((u) => u.id === U);

function invoice({ end = MAR, sub = 'sub_1', customer = 'cus_1', userId, legacy = false } = {}) {
    const lines = { data: [{ period: { start: end - 2592000, end }, parent: { type: 'subscription_item_details' } }] };
    if (legacy) return { object: 'invoice', subscription: sub, customer, lines };
    return {
        object: 'invoice',
        customer,
        parent: { type: 'subscription_details', subscription_details: { subscription: sub, metadata: userId ? { userId } : {} } },
        lines,
    };
}

beforeEach(() => {
    supabase = createFakeSupabase({
        tables: { users: [{ id: U, subscription_status: 'trial', premium_until: null, cancel_at_period_end: false }] },
    });
    stripe = stripeMock();
    app = createApp({ stripe, supabase, env: { STRIPE_WEBHOOK_SECRET: 'whsec' }, logger: silent });
});

describe('leitura dos objetos do Stripe', () => {
    it('acha a assinatura da fatura no formato novo e no antigo', () => {
        expect(invoiceSubscriptionId(invoice())).toBe('sub_1');
        expect(invoiceSubscriptionId(invoice({ legacy: true }))).toBe('sub_1');
    });
    it('fim do período: linhas da fatura e itens da assinatura (com reserva no campo antigo)', () => {
        expect(invoicePeriodEnd(invoice())).toBe(MAR);
        expect(subscriptionPeriodEnd({ items: { data: [{ current_period_end: FEB }] } })).toBe(FEB);
        expect(subscriptionPeriodEnd({ current_period_end: MAR, items: { data: [{}] } })).toBe(MAR);
    });
});

describe('checkout.session.completed', () => {
    it('dá Premium até o fim do período da assinatura e guarda os ids do Stripe', async () => {
        const res = await send({ type: 'checkout.session.completed', data: { object: { metadata: { userId: U }, subscription: 'sub_1', customer: 'cus_1' } } });
        expect(res.status).toBe(200);
        expect(stripe.subscriptions.retrieve).toHaveBeenCalledWith('sub_1');
        expect(user()).toMatchObject({
            subscription_status: 'premium',
            premium_until: new Date(FEB * 1000).toISOString(),
            stripe_subscription_id: 'sub_1',
            stripe_customer_id: 'cus_1',
            cancel_at_period_end: false,
        });
    });

    it('se o Stripe falhar ao ler a assinatura, usa a reserva de 1 mês', async () => {
        stripe.subscriptions.retrieve.mockRejectedValueOnce(new Error('fora do ar'));
        const res = await send({ type: 'checkout.session.completed', data: { object: { metadata: { userId: U }, subscription: 'sub_1' } } });
        expect(res.status).toBe(200);
        const days = (Date.parse(user().premium_until) - Date.now()) / 86400000;
        expect(days).toBeGreaterThan(27);
        expect(days).toBeLessThan(32);
    });
});

describe('invoice.paid (renovação)', () => {
    it('estende premium_until até o fim do período pago, achando o usuário pelo metadata', async () => {
        const res = await send({ type: 'invoice.paid', data: { object: invoice({ userId: U }) } });
        expect(res.status).toBe(200);
        expect(user().premium_until).toBe(new Date(MAR * 1000).toISOString());
        expect(user().subscription_status).toBe('premium');
    });

    it('acha o usuário pelo stripe_subscription_id quando não há metadata (formato antigo)', async () => {
        user().stripe_subscription_id = 'sub_1';
        await send({ type: 'invoice.paid', data: { object: invoice({ legacy: true }) } });
        expect(user().premium_until).toBe(new Date(MAR * 1000).toISOString());
    });

    it('acha o usuário pelo stripe_customer_id como último recurso', async () => {
        user().stripe_customer_id = 'cus_9';
        await send({ type: 'invoice.paid', data: { object: invoice({ sub: 'sub_novo', customer: 'cus_9' }) } });
        expect(user().premium_until).toBe(new Date(MAR * 1000).toISOString());
        expect(user().stripe_subscription_id).toBe('sub_novo');
    });

    it('fatura antiga chegando depois não encurta o acesso (eventos fora de ordem)', async () => {
        await send({ type: 'invoice.paid', data: { object: invoice({ userId: U, end: MAR }) } });
        await send({ type: 'invoice.paid', data: { object: invoice({ userId: U, end: FEB }) } });
        expect(user().premium_until).toBe(new Date(MAR * 1000).toISOString());
    });

    it('mesmo evento duas vezes dá o mesmo resultado (Stripe reenvia)', async () => {
        await send({ type: 'invoice.paid', data: { object: invoice({ userId: U }) } });
        const first = { ...user() };
        await send({ type: 'invoice.paid', data: { object: invoice({ userId: U }) } });
        expect(user()).toEqual(first);
    });

    it('não mexe no aviso de cancelamento agendado', async () => {
        user().cancel_at_period_end = true;
        await send({ type: 'invoice.paid', data: { object: invoice({ userId: U }) } });
        expect(user().cancel_at_period_end).toBe(true);
    });

    it('fatura sem assinatura (avulsa) ou de usuário desconhecido é ignorada com 200', async () => {
        const avulsa = { object: 'invoice', customer: 'cus_x', lines: { data: [] } };
        expect((await send({ type: 'invoice.paid', data: { object: avulsa } })).status).toBe(200);
        expect((await send({ type: 'invoice.paid', data: { object: invoice({ sub: 'sub_x', customer: 'cus_x' }) } })).status).toBe(200);
        expect(user().premium_until).toBeNull();
    });
});

describe('customer.subscription.deleted', () => {
    it('volta a trial e mantém o acesso até o fim do período já pago', async () => {
        const futureEnd = Math.floor(Date.now() / 1000) + 10 * 86400;
        Object.assign(user(), { subscription_status: 'premium', premium_until: new Date(futureEnd * 1000).toISOString(), stripe_subscription_id: 'sub_1', cancel_at_period_end: true });
        const res = await send({ type: 'customer.subscription.deleted', data: { object: { id: 'sub_1', customer: 'cus_1', ended_at: Math.floor(Date.now() / 1000), items: { data: [{ current_period_end: futureEnd }] }, metadata: {} } } });
        expect(res.status).toBe(200);
        expect(user()).toMatchObject({
            subscription_status: 'trial',
            premium_until: new Date(futureEnd * 1000).toISOString(),
            cancel_at_period_end: false,
        });
    });

    it('se o período pago já passou, o acesso termina agora', async () => {
        user().stripe_subscription_id = 'sub_1';
        const before = Date.now();
        await send({ type: 'customer.subscription.deleted', data: { object: { id: 'sub_1', items: { data: [{ current_period_end: T('2026-01-01T00:00:00Z') }] } } } });
        const until = Date.parse(user().premium_until);
        expect(until).toBeGreaterThanOrEqual(before - 1000);
        expect(until).toBeLessThanOrEqual(Date.now() + 1000);
        expect(user().subscription_status).toBe('trial');
    });
});

describe('customer.subscription.updated (portal do Stripe)', () => {
    const sub = (over = {}) => ({
        id: 'sub_1', customer: 'cus_1', status: 'active', cancel_at_period_end: false, cancel_at: null,
        items: { data: [{ current_period_end: MAR }] }, metadata: { userId: U }, ...over,
    });
    const updated = (over) => send({ type: 'customer.subscription.updated', data: { object: sub(over) } });
    const premium = (over = {}) => Object.assign(user(), {
        subscription_status: 'premium', premium_until: new Date(FEB * 1000).toISOString(),
        stripe_subscription_id: 'sub_1', stripe_customer_id: 'cus_1', cancel_at_period_end: false, ...over,
    });

    it('cancelar pelo portal marca cancel_at_period_end e mantém o acesso', async () => {
        premium();
        const res = await updated({ cancel_at_period_end: true, items: { data: [{ current_period_end: FEB }] } });
        expect(res.status).toBe(200);
        expect(user()).toMatchObject({ cancel_at_period_end: true, subscription_status: 'premium', premium_until: new Date(FEB * 1000).toISOString() });
    });

    it('cancelamento com data (cancel_at, portal em versões novas) também conta como agendado', async () => {
        premium();
        await updated({ cancel_at: FEB, items: { data: [{ current_period_end: FEB }] } });
        expect(user().cancel_at_period_end).toBe(true);
    });

    it('reativar pelo portal desmarca o cancelamento', async () => {
        premium({ cancel_at_period_end: true });
        await updated({ cancel_at_period_end: false, items: { data: [{ current_period_end: FEB }] } });
        expect(user()).toMatchObject({ cancel_at_period_end: false, subscription_status: 'premium' });
    });

    it('período novo estende premium_until; período antigo nunca encurta', async () => {
        premium();
        await updated();
        expect(user().premium_until).toBe(new Date(MAR * 1000).toISOString());
        await updated({ items: { data: [{ current_period_end: FEB }] } });
        expect(user().premium_until).toBe(new Date(MAR * 1000).toISOString());
    });

    it('acha o usuário pela assinatura quando não há metadata', async () => {
        premium();
        await updated({ metadata: {}, cancel_at_period_end: true });
        expect(user().cancel_at_period_end).toBe(true);
    });

    it('past_due só sincroniza o aviso: não estende nem tira o acesso', async () => {
        premium();
        await updated({ status: 'past_due', cancel_at_period_end: true });
        expect(user()).toMatchObject({ cancel_at_period_end: true, subscription_status: 'premium', premium_until: new Date(FEB * 1000).toISOString() });
    });

    it('status canceled / incomplete são ignorados (o deleted cuida do fim)', async () => {
        premium();
        for (const status of ['canceled', 'incomplete', 'incomplete_expired']) {
            const res = await updated({ status, cancel_at_period_end: true });
            expect(res.status).toBe(200);
        }
        expect(user()).toMatchObject({ cancel_at_period_end: false, premium_until: new Date(FEB * 1000).toISOString() });
    });

    it('assinatura de outro cliente do Stripe não mexe na conta (mesmo com userId no metadata)', async () => {
        premium();
        await updated({ customer: 'cus_outro', id: 'sub_outro', cancel_at_period_end: true });
        expect(user()).toMatchObject({ cancel_at_period_end: false, stripe_subscription_id: 'sub_1', stripe_customer_id: 'cus_1' });
    });

    it('assinatura antiga não ativa não sobrescreve a atual', async () => {
        premium({ stripe_subscription_id: 'sub_novo' });
        await updated({ id: 'sub_velho', status: 'past_due', cancel_at_period_end: true });
        expect(user()).toMatchObject({ cancel_at_period_end: false, stripe_subscription_id: 'sub_novo' });
    });

    it('mesmo evento duas vezes dá o mesmo resultado e atualiza o congelamento', async () => {
        premium();
        await updated({ cancel_at_period_end: true });
        const first = { ...user() };
        await updated({ cancel_at_period_end: true });
        expect(user()).toEqual(first);
        expect(supabase.log.filter((l) => l.rpc === 'refresh_property_freeze')).toHaveLength(2);
    });

    it('usuário desconhecido é ignorado com 200', async () => {
        const res = await updated({ id: 'sub_x', customer: 'cus_x', metadata: {} });
        expect(res.status).toBe(200);
        expect(user().cancel_at_period_end).toBe(false);
    });
});

describe('invoice.payment_failed', () => {
    it('só registra: não tira o acesso', async () => {
        Object.assign(user(), { subscription_status: 'premium', premium_until: '2027-03-16T00:00:00.000Z' });
        const res = await send({ type: 'invoice.payment_failed', data: { object: invoice({ userId: U }) } });
        expect(res.status).toBe(200);
        expect(user()).toMatchObject({ subscription_status: 'premium', premium_until: '2027-03-16T00:00:00.000Z' });
        expect(supabase.log.some((l) => l.rpc === 'refresh_property_freeze')).toBe(false);
    });
});

describe('congelamento (D5) depois de mudar a assinatura', () => {
    it('chama refresh_property_freeze do usuário em cada atualização', async () => {
        await send({ type: 'invoice.paid', data: { object: invoice({ userId: U }) } });
        user().stripe_subscription_id = 'sub_1';
        await send({ type: 'customer.subscription.deleted', data: { object: { id: 'sub_1' } } });
        const calls = supabase.log.filter((l) => l.rpc === 'refresh_property_freeze');
        expect(calls).toHaveLength(2);
        expect(calls[0].args).toEqual({ p_user: U });
    });

    it('se a função ainda não existir no banco, o webhook segue com 200', async () => {
        const res = await send({ type: 'invoice.paid', data: { object: invoice({ userId: U }) } });
        expect(res.status).toBe(200);
    });
});

describe('robustez', () => {
    it('erro ao gravar no banco responde 500 (o Stripe tenta de novo)', async () => {
        const broken = createFakeSupabase({ tables: { users: [{ id: U }] } });
        broken.from = () => ({
            select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: { message: 'db fora' } }) }) }),
        });
        const a = createApp({ stripe, supabase: broken, env: {}, logger: silent });
        const res = await request(a).post('/api/stripe/webhook').set('Content-Type', 'application/json')
            .send(JSON.stringify({ type: 'invoice.paid', data: { object: invoice({ userId: U }) } }));
        expect(res.status).toBe(500);
    });

    it('tipo de evento não tratado responde 200 sem mexer em nada', async () => {
        const res = await send({ type: 'charge.refunded', data: { object: {} } });
        expect(res.status).toBe(200);
        expect(user().subscription_status).toBe('trial');
    });

    it('checkout manda o userId também para o metadata da assinatura', async () => {
        const a = createApp({ stripe, supabase: createFakeSupabase({ users: { tk: { id: U } } }), env: { PRICE: 'price_x' }, logger: silent });
        await request(a).post('/api/stripe/create-checkout-session').set('Authorization', 'Bearer tk').send({});
        expect(stripe.checkout.sessions.create.mock.calls[0][0].subscription_data).toEqual({ metadata: { userId: U } });
    });

    it('checkout libera o campo de código promocional e não fixa cupom', async () => {
        const a = createApp({ stripe, supabase: createFakeSupabase({ users: { tk: { id: U } } }), env: { PRICE: 'price_x' }, logger: silent });
        const res = await request(a).post('/api/stripe/create-checkout-session').set('Authorization', 'Bearer tk').send({});
        expect(res.status).toBe(200);
        const args = stripe.checkout.sessions.create.mock.calls[0][0];
        expect(args.allow_promotion_codes).toBe(true);
        expect(args).not.toHaveProperty('discounts');
    });
});
