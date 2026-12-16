// Middleware de autenticação: exige "Authorization: Bearer <access_token do Supabase>".
// Valida o token no Supabase Auth (supabase.auth.getUser) e expõe o usuário em req.user.
// As rotas protegidas devem usar SEMPRE req.user.id, nunca um userId vindo do corpo.

const BEARER_RE = /^Bearer\s+(\S+)$/i;

function createRequireAuth(supabase, logger = console) {
    if (!supabase || !supabase.auth || typeof supabase.auth.getUser !== 'function') {
        throw new Error('createRequireAuth: cliente Supabase inválido');
    }

    return async function requireAuth(req, res, next) {
        const header = req.get('authorization') || '';
        const match = header.match(BEARER_RE);

        if (!match) {
            return res.status(401).json({ error: 'Autenticação necessária.' });
        }

        try {
            const { data, error } = await supabase.auth.getUser(match[1]);

            if (error || !data || !data.user || !data.user.id) {
                return res.status(401).json({ error: 'Sessão inválida ou expirada.' });
            }

            req.user = data.user;
            return next();
        } catch (err) {
            // Falha ao falar com o Supabase Auth: não libera a rota.
            logger.error('[auth] Falha ao validar token:', err && err.message);
            return res.status(503).json({ error: 'Serviço de autenticação indisponível. Tente novamente.' });
        }
    };
}

module.exports = { createRequireAuth };
