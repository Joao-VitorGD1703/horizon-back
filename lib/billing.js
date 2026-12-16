// Regras de assinatura a partir dos eventos do Stripe (P3).
// premium_until passa a seguir o fim do período pago no Stripe, e não mais "agora + 1 mês".
// Conferido nos tipos do pacote instalado (stripe 20.x, apiVersion 2026-02-25.clover):
// current_period_end só existe nos itens da assinatura; a fatura aponta a assinatura em
// parent.subscription_details. Funciona com o formato novo (2025-03-31.basil em diante: invoice.parent.subscription_details,
// período nos itens) e com o antigo (invoice.subscription, subscription.current_period_end).

const toIso = (unixSeconds) => new Date(unixSeconds * 1000).toISOString();

function idOf(value) {
    if (!value) return null;
    return typeof value === 'string' ? value : value.id || null;
}

/** Id da assinatura de uma fatura (formato novo e antigo). */
function invoiceSubscriptionId(invoice) {
    return idOf(invoice?.parent?.subscription_details?.subscription) || idOf(invoice?.subscription);
}

/** userId gravado na assinatura (subscription_data.metadata no checkout). */
function invoiceUserId(invoice) {
    return invoice?.parent?.subscription_details?.metadata?.userId
        || invoice?.subscription_details?.metadata?.userId
        || null;
}

/** Maior fim de período entre as linhas de assinatura da fatura (unix s) ou null. */
function invoicePeriodEnd(invoice) {
    const lines = invoice?.lines?.data || [];
    const ends = lines
        .filter((l) => !l.parent || l.parent.type === 'subscription_item_details' || l.type === 'subscription')
        .map((l) => l?.period?.end)
        .filter((n) => Number.isFinite(n));
    return ends.length ? Math.max(...ends) : null;
}

/** Fim do período atual de uma assinatura (itens no formato novo; campo raiz no antigo). */
function subscriptionPeriodEnd(subscription) {
    const itemEnds = (subscription?.items?.data || [])
        .map((i) => i.current_period_end)
        .filter((n) => Number.isFinite(n));
    if (itemEnds.length) return Math.min(...itemEnds);
    return Number.isFinite(subscription?.current_period_end) ? subscription.current_period_end : null;
}

function createBilling({ supabase, stripe, logger = console }) {
    /** Acha o id do usuário: metadata → stripe_subscription_id → stripe_customer_id. */
    async function findUserId({ userId, subscriptionId, customerId }) {
        if (userId) return userId;
        for (const [column, value] of [['stripe_subscription_id', subscriptionId], ['stripe_customer_id', customerId]]) {
            if (!value) continue;
            const { data, error } = await supabase.from('users').select('id').eq(column, value).maybeSingle();
            if (error) throw error;
            if (data?.id) return data.id;
        }
        return null;
    }

    /** Estende premium_until (nunca encurta: eventos podem chegar fora de ordem). */
    async function extendPremium(userId, periodEndIso, extra = {}) {
        const { data: current, error: readError } = await supabase
            .from('users').select('premium_until').eq('id', userId).maybeSingle();
        if (readError) throw readError;

        const values = { subscription_status: 'premium', ...extra };
        const currentMs = current?.premium_until ? Date.parse(current.premium_until) : 0;
        if (!currentMs || Date.parse(periodEndIso) > currentMs) values.premium_until = periodEndIso;

        const { error } = await supabase.from('users').update(values).eq('id', userId);
        if (error) throw error;
        return values;
    }

    async function onCheckoutCompleted(session) {
        const userId = session?.metadata?.userId;
        if (!userId) return { handled: false, reason: 'sem userId' };

        const subscriptionId = idOf(session.subscription);
        const customerId = idOf(session.customer);

        let periodEnd = null;
        if (subscriptionId) {
            try {
                periodEnd = subscriptionPeriodEnd(await stripe.subscriptions.retrieve(subscriptionId));
            } catch (err) {
                logger.error('[billing] não consegui ler a assinatura no Stripe:', err.message);
            }
        }
        // Reserva: 1 mês. A fatura paga (invoice.paid) corrige para o fim exato do período.
        const fallback = new Date();
        fallback.setMonth(fallback.getMonth() + 1);
        const periodEndIso = periodEnd ? toIso(periodEnd) : fallback.toISOString();

        const extra = { cancel_at_period_end: false };
        if (subscriptionId) extra.stripe_subscription_id = subscriptionId;
        if (customerId) extra.stripe_customer_id = customerId;

        const values = await extendPremium(userId, periodEndIso, extra);
        return { handled: true, userId, values };
    }

    async function onInvoicePaid(invoice) {
        const subscriptionId = invoiceSubscriptionId(invoice);
        if (!subscriptionId) return { handled: false, reason: 'fatura sem assinatura' };

        const periodEnd = invoicePeriodEnd(invoice);
        if (!periodEnd) return { handled: false, reason: 'fatura sem período' };

        const customerId = idOf(invoice.customer);
        const userId = await findUserId({ userId: invoiceUserId(invoice), subscriptionId, customerId });
        if (!userId) return { handled: false, reason: 'usuário não encontrado' };

        const extra = { stripe_subscription_id: subscriptionId };
        if (customerId) extra.stripe_customer_id = customerId;
        const values = await extendPremium(userId, toIso(periodEnd), extra);
        return { handled: true, userId, values };
    }

    // Decisão de Gen (6): volta a 'trial' e mantém o acesso até o fim do período já pago
    // (ou até agora, se ele já passou).
    async function onSubscriptionDeleted(subscription) {
        const subscriptionId = idOf(subscription);
        const userId = await findUserId({
            userId: subscription?.metadata?.userId,
            subscriptionId,
            customerId: idOf(subscription?.customer),
        });
        if (!userId) return { handled: false, reason: 'usuário não encontrado' };

        const periodEnd = subscriptionPeriodEnd(subscription);
        const now = Date.now();
        const untilMs = periodEnd && periodEnd * 1000 > now ? periodEnd * 1000 : now;
        const values = { subscription_status: 'trial', premium_until: new Date(untilMs).toISOString(), cancel_at_period_end: false };
        const { error } = await supabase.from('users').update(values).eq('id', userId);
        if (error) throw error;
        return { handled: true, userId, values };
    }

    // Mudanças feitas fora do app (portal do Stripe): cancelar, reativar, trocar período.
    // Sincroniza o aviso de cancelamento e o fim do período. Nunca tira acesso aqui
    // (decisão 6: quem volta a 'trial' é customer.subscription.deleted).
    // Campos conferidos nos tipos do stripe 20.4.1: cancel_at_period_end (boolean),
    // cancel_at (unix s | null, usado pelo portal em versões novas), período nos itens.
    const SYNCABLE = ['active', 'trialing', 'past_due', 'unpaid', 'paused'];
    async function onSubscriptionUpdated(subscription) {
        const status = subscription?.status;
        if (!SYNCABLE.includes(status)) return { handled: false, reason: `status ${status || '?'} ignorado` };

        const subscriptionId = idOf(subscription);
        const customerId = idOf(subscription.customer);
        const userId = await findUserId({ userId: subscription.metadata?.userId, subscriptionId, customerId });
        if (!userId) return { handled: false, reason: 'usuário não encontrado' };

        const { data: row, error: readError } = await supabase
            .from('users').select('premium_until, stripe_subscription_id, stripe_customer_id').eq('id', userId).maybeSingle();
        if (readError) throw readError;
        if (!row) return { handled: false, reason: 'usuário não encontrado' };
        // Assinatura de outro cliente do Stripe não mexe nesta conta.
        if (row.stripe_customer_id && customerId && row.stripe_customer_id !== customerId) {
            logger.error(`[billing] assinatura ${subscriptionId} é de outro cliente do Stripe; usuário ${userId} não alterado.`);
            return { handled: false, reason: 'cliente do Stripe diferente' };
        }
        // Assinatura antiga que não está ativa não sobrescreve a atual.
        if (row.stripe_subscription_id && row.stripe_subscription_id !== subscriptionId && status !== 'active') {
            return { handled: false, reason: 'não é a assinatura atual' };
        }

        const extra = {
            cancel_at_period_end: Boolean(subscription.cancel_at_period_end || subscription.cancel_at),
            stripe_subscription_id: subscriptionId,
        };
        if (customerId) extra.stripe_customer_id = customerId;

        const periodEnd = subscriptionPeriodEnd(subscription);
        let values;
        if (status === 'active' && periodEnd) {
            values = await extendPremium(userId, toIso(periodEnd), extra); // nunca encurta
        } else {
            const { error } = await supabase.from('users').update(extra).eq('id', userId);
            if (error) throw error;
            values = extra;
        }
        return { handled: true, userId, values };
    }

    // Só registra: o Stripe tenta cobrar de novo e, se desistir, manda customer.subscription.deleted.
    async function onPaymentFailed(invoice) {
        logger.warn(`[billing] pagamento recusado (assinatura ${invoiceSubscriptionId(invoice) || '?'}); acesso mantido.`);
        return { handled: false, reason: 'só registro' };
    }

    /** D5: congela/descongela imóveis conforme o plano. Não falha o webhook se a função não existir ainda. */
    async function refreshFreeze(userId) {
        try {
            const { error } = await supabase.rpc('refresh_property_freeze', { p_user: userId });
            if (error) logger.warn('[billing] refresh_property_freeze falhou:', error.message);
        } catch (err) {
            logger.warn('[billing] refresh_property_freeze falhou:', err.message);
        }
    }

    const handlers = {
        'checkout.session.completed': onCheckoutCompleted,
        'invoice.paid': onInvoicePaid,
        'customer.subscription.deleted': onSubscriptionDeleted,
        'customer.subscription.updated': onSubscriptionUpdated,
        'invoice.payment_failed': onPaymentFailed,
    };

    /** Processa um evento já verificado. Tipos não tratados são ignorados. */
    async function handleEvent(event) {
        const handler = handlers[event?.type];
        if (!handler) return { handled: false, reason: 'tipo ignorado' };
        const result = await handler(event.data.object);
        if (result.handled) await refreshFreeze(result.userId);
        return result;
    }

    // Estados em que ainda há o que cancelar no Stripe.
    const CANCELABLE = ['active', 'trialing', 'past_due', 'unpaid', 'incomplete', 'paused'];

    /**
     * Agenda o cancelamento no Stripe (cancel_at_period_end) e só então marca no banco.
     * A assinatura vem do banco (ou do Stripe pelo customer do usuário), nunca do pedido.
     * Repetir é seguro: se já estiver agendado, não chama o update de novo.
     */
    async function cancelAtPeriodEnd(userId) {
        const { data: row, error: readError } = await supabase
            .from('users')
            .select('premium_until, stripe_subscription_id, stripe_customer_id')
            .eq('id', userId)
            .maybeSingle();
        if (readError) throw readError;
        if (!row) throw new BillingError(404, 'NOT_FOUND', 'Usuário não encontrado.');

        let subscription = null;
        if (row.stripe_subscription_id) {
            try {
                subscription = await stripe.subscriptions.retrieve(row.stripe_subscription_id);
            } catch (err) {
                if (err?.code !== 'resource_missing') throw new BillingError(502, 'STRIPE_ERROR', 'Não foi possível falar com o Stripe. Tente de novo.', err);
            }
        }
        if ((!subscription || !CANCELABLE.includes(subscription.status)) && row.stripe_customer_id) {
            try {
                const list = await stripe.subscriptions.list({ customer: row.stripe_customer_id, status: 'all', limit: 10 });
                subscription = (list?.data || []).find((s) => CANCELABLE.includes(s.status)) || subscription;
            } catch (err) {
                throw new BillingError(502, 'STRIPE_ERROR', 'Não foi possível falar com o Stripe. Tente de novo.', err);
            }
        }
        if (!subscription || !CANCELABLE.includes(subscription.status)) {
            throw new BillingError(409, 'NO_SUBSCRIPTION', 'Nenhuma assinatura ativa encontrada para cancelar.');
        }
        // Defesa extra: a assinatura precisa ser deste usuário.
        const ownerId = subscription.metadata?.userId;
        const ownerCustomer = idOf(subscription.customer);
        if ((ownerId && ownerId !== userId) || (row.stripe_customer_id && ownerCustomer && ownerCustomer !== row.stripe_customer_id)) {
            logger.error(`[billing] assinatura ${subscription.id} não pertence ao usuário ${userId}; cancelamento recusado.`);
            throw new BillingError(409, 'NO_SUBSCRIPTION', 'Nenhuma assinatura ativa encontrada para cancelar.');
        }

        let updated = subscription;
        if (!subscription.cancel_at_period_end) {
            try {
                updated = await stripe.subscriptions.update(subscription.id, { cancel_at_period_end: true });
            } catch (err) {
                throw new BillingError(502, 'STRIPE_ERROR', 'Não foi possível cancelar no Stripe. Nada foi alterado; tente de novo.', err);
            }
        }

        const periodEnd = subscriptionPeriodEnd(updated);
        const values = { cancel_at_period_end: true, stripe_subscription_id: updated.id };
        const currentMs = row.premium_until ? Date.parse(row.premium_until) : 0;
        if (periodEnd && periodEnd * 1000 > currentMs) values.premium_until = toIso(periodEnd);
        const { error } = await supabase.from('users').update(values).eq('id', userId);
        if (error) throw error; // o Stripe já agendou; repetir o pedido corrige o banco

        return {
            subscriptionId: updated.id,
            subscription_ends_at: values.premium_until || row.premium_until || (periodEnd ? toIso(periodEnd) : null),
        };
    }

    return { handleEvent, cancelAtPeriodEnd };
}

class BillingError extends Error {
    constructor(status, code, message, cause) {
        super(message);
        this.status = status;
        this.code = code;
        if (cause) this.cause = cause;
    }
}

module.exports = {
    createBilling,
    BillingError,
    invoiceSubscriptionId,
    invoicePeriodEnd,
    subscriptionPeriodEnd,
};
