// Plano do usuário, decidido no server (o navegador só mostra; quem barra é aqui).
// Mesma regra de public.is_premium() no banco e de hasActiveSubscription() no front:
//   ativo (is_active diferente de false) E (premium_until no futuro OU subscription_status = 'premium').
// Lê public.users com a chave de serviço; não depende da migração F1 estar aplicada.

const PREMIUM_REQUIRED = Object.freeze({
    error: 'Recurso exclusivo do plano Premium.',
    code: 'PREMIUM_REQUIRED',
});

function premiumFromRow(row, nowDate) {
    if (!row) return false;
    if (row.is_active === false) return false;
    if (row.subscription_status === 'premium') return true;
    if (!row.premium_until) return false;
    const until = new Date(row.premium_until);
    return !Number.isNaN(until.getTime()) && until.getTime() > nowDate.getTime();
}

function createPlan({ supabase, now = () => new Date() }) {
    async function isPremium(userId) {
        if (!userId) return false;
        const { data, error } = await supabase
            .from('users')
            .select('is_active, premium_until, subscription_status')
            .eq('id', userId)
            .maybeSingle();
        if (error) throw new Error(`Falha ao ler o plano: ${error.message}`);
        return premiumFromRow(data, now());
    }

    // Middleware: usar depois do requireAuth.
    function requirePremium(logger = console) {
        return async (req, res, next) => {
            try {
                if (await isPremium(req.user?.id)) return next();
                return res.status(403).json(PREMIUM_REQUIRED);
            } catch (err) {
                logger.error('[plano] erro ao verificar Premium:', err.message);
                return res.status(500).json({ error: 'Não foi possível verificar seu plano. Tente novamente.' });
            }
        };
    }

    return { isPremium, requirePremium };
}

module.exports = { createPlan, premiumFromRow, PREMIUM_REQUIRED };
