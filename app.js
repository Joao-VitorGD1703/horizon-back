const express = require('express');
const cors = require('cors');
const { createRequireAuth } = require('./middleware/requireAuth');

const allowedOrigins = [
    'https://www.horizonrevenuelmtd.com',
    'https://horizonrevenuelmtd.com',
    'https://horizon-revenue.vercel.app',
    'http://localhost:5173',
    'http://localhost:3000',
];

/**
 * Monta o app Express com as dependências injetadas (facilita testes com mocks).
 * @param {object} deps
 * @param {object} deps.stripe    cliente Stripe
 * @param {object} deps.supabase  cliente Supabase (service role)
 * @param {object} [deps.env]     variáveis de ambiente (padrão: process.env)
 * @param {Function} [deps.fetchImpl] fetch usado para chamar o Gemini (padrão: fetch global)
 * @param {object} [deps.logger]  logger (padrão: console)
 */
function createApp({ stripe, supabase, env = process.env, fetchImpl = globalThis.fetch, logger = console }) {
    const app = express();
    const requireAuth = createRequireAuth(supabase, logger);

    const corsOptions = {
        origin: (origin, callback) => {
            // Permite requisições sem origin (ex: Postman, curl) e origens autorizadas
            if (!origin || allowedOrigins.includes(origin)) {
                callback(null, true);
            } else {
                logger.warn(`[CORS] Origem bloqueada: ${origin}`);
                // Usa false em vez de Error para evitar 500 sem headers CORS no Express 5
                callback(null, false);
            }
        },
        methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
        allowedHeaders: ['Content-Type', 'Authorization'],
        credentials: true,
    };

    app.use(cors(corsOptions));

    // Responde ao preflight OPTIONS em todas as rotas
    app.options(/(.*)/, cors(corsOptions));

    // Webhook endpoint MUST use raw body for Stripe signature verification
    // It must be defined before express.json()
    // Sem login: a autenticidade vem da assinatura do Stripe.
    app.post('/api/stripe/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
        const signature = req.headers['stripe-signature'];
        const endpointSecret = env.STRIPE_WEBHOOK_SECRET;

        let event;

        try {
            event = stripe.webhooks.constructEvent(
                req.body,
                signature,
                endpointSecret
            );
        } catch (err) {
            logger.error(`⚠️  Webhook signature verification failed.`, err.message);
            return res.status(400).send(`Webhook Error: ${err.message}`);
        }

        // Handle the checkout.session.completed event
        if (event.type === 'checkout.session.completed') {
            const session = event.data.object;

            // Retrieve the userId from metadata
            const userId = session.metadata.userId;

            if (userId) {
                try {
                    // Calculate grace period end: 1 month from now
                    const subscriptionEndsAt = new Date();
                    subscriptionEndsAt.setMonth(subscriptionEndsAt.getMonth() + 1);

                    const { error } = await supabase
                        .from('users')
                        .update({
                            subscription_status: 'premium',
                            premium_until: subscriptionEndsAt.toISOString(),
                            cancel_at_period_end: false
                        })
                        .eq('id', userId);

                    if (error) {
                        logger.error('Error updating user in Supabase:', error);
                    } else {
                        logger.log(`Payment successful for user ${userId}. Premium active until ${subscriptionEndsAt.toISOString()}.`);
                    }
                } catch (updateError) {
                    logger.error('Supabase update exception:', updateError);
                }
            }
        }

        // Return a 200 response to acknowledge receipt of the event
        res.status(200).send();
    });

    // Middleware for parsing JSON for the rest of the endpoints
    app.use(express.json());

    // O usuário vem do token (req.user); qualquer userId no corpo é ignorado.
    app.post('/api/stripe/create-checkout-session', requireAuth, async (req, res) => {
        try {
            const userId = req.user.id;

            const session = await stripe.checkout.sessions.create({
                payment_method_types: ['card'],
                mode: 'subscription',
                // discounts: [{ coupon: '' }],
                line_items: [
                    {
                        price: env.PRICE,
                        quantity: 1,
                    },
                ],
                metadata: { userId },
                success_url: `${env.FRONTEND_URL || 'http://localhost:5173'}/success`,
                cancel_url: `${env.FRONTEND_URL || 'http://localhost:5173'}/dashboard`,
            });

            res.status(200).json({ url: session.url });
        } catch (error) {
            logger.error('Error creating checkout session:', error);
            res.status(500).json({ error: error.message });
        }
    });

    // Endpoint to schedule subscription cancellation at period end.
    // The user keeps Premium access until subscription_ends_at, then loses it.
    // O usuário vem do token (req.user); qualquer userId no corpo é ignorado.
    app.post('/api/stripe/cancel-subscription', requireAuth, async (req, res) => {
        try {
            const userId = req.user.id;

            // Fetch current subscription_ends_at so we can return it to the frontend
            const { data: userData, error: fetchError } = await supabase
                .from('users')
                .select('premium_until')
                .eq('id', userId)
                .single();

            if (fetchError) {
                logger.error('Error fetching user in Supabase:', fetchError);
                return res.status(500).json({ error: 'Failed to fetch subscription data' });
            }

            // Mark cancellation scheduled — do NOT revert status yet; access remains until subscription_ends_at
            const { error } = await supabase
                .from('users')
                .update({ cancel_at_period_end: true })
                .eq('id', userId);

            if (error) {
                logger.error('Error updating user in Supabase:', error);
                return res.status(500).json({ error: 'Failed to cancel subscription' });
            }

            const endsAt = userData?.premium_until || null;
            logger.log(`Cancellation scheduled for user ${userId}. Access remains until ${endsAt}.`);
            res.status(200).json({
                message: 'Cancellation scheduled. Access remains until period end.',
                cancel_at_period_end: true,
                subscription_ends_at: endsAt
            });
        } catch (error) {
            logger.error('Error creating cancel request:', error);
            res.status(500).json({ error: error.message });
        }
    });

    // ─── Gemini AI Proxy ─────────────────────────────────────────────────────
    // Recebe { userMsg, datasetContext } do frontend (com login).
    // Monta o prompt de Revenue Management e repassa ao Google Generative AI API.
    // Evita erros de CORS e mantém a chave de API segura no servidor.
    app.post('/api/gemini/generate', requireAuth, async (req, res) => {
        // Timeout de 25s para não deixar a conexão travada no Render
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 25000);

        try {
            const { userMsg, datasetContext } = req.body || {};

            if (!userMsg) {
                clearTimeout(timeoutId);
                return res.status(400).json({ error: 'O campo "userMsg" é obrigatório.' });
            }

            const apiKey = env.GEMINI_API_KEY;
            if (!apiKey) {
                clearTimeout(timeoutId);
                return res.status(500).json({ error: 'GEMINI_API_KEY não configurada no servidor.' });
            }

            // Limita o contexto a 200 linhas para evitar payloads gigantes que travam o Render
            const contextData = Array.isArray(datasetContext)
                ? datasetContext.slice(0, 200)
                : datasetContext;
            const dataContext = contextData ? JSON.stringify(contextData) : 'Nenhum dado de contexto fornecido.';

            const prompt = `Você é um Especialista em Revenue Management e Posicionamento de Preços Hoteleiros. REGRAS: Fale EXCLUSIVAMENTE sobre valores hoteleiros, precificação, ocupação e posicionamento de mercado. Se a pergunta do usuário for sobre qualquer outro assunto, recuse-se a responder e diga que só pode ajudar com gestão de receita hoteleira. Dados: ${dataContext}. Pergunta: "${userMsg}". Responda em markdown: título H3, parágrafos curtos, números em **negrito**, bullet points para sugestões. Seja direto e objetivo.`;

            const geminiUrl = `https://generativelanguage.googleapis.com/v1/models/gemini-2.5-flash:generateContent?key=${apiKey}`;

            const response = await fetchImpl(geminiUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    contents: [{ parts: [{ text: prompt }] }]
                }),
                signal: controller.signal,
            });

            clearTimeout(timeoutId);

            if (!response.ok) {
                const errorData = await response.json().catch(() => ({}));
                logger.error('Gemini API error:', errorData);
                return res.status(response.status).json({
                    error: 'Erro na API do Gemini',
                    details: errorData
                });
            }

            const data = await response.json();
            const text = data?.candidates?.[0]?.content?.parts?.[0]?.text ?? '';

            res.status(200).json({ text });
        } catch (error) {
            clearTimeout(timeoutId);
            if (error.name === 'AbortError') {
                logger.error('[Gemini] Timeout: requisição demorou mais de 25s');
                return res.status(504).json({ error: 'A IA demorou demais para responder. Tente novamente.' });
            }
            logger.error('Erro na rota /api/gemini/generate:', error);
            res.status(500).json({ error: error.message });
        }
    });

    // Simple health check endpoint
    app.get('/health', (req, res) => {
        res.status(200).send('Stripe Backend is running!');
    });

    // Global error handler — garante que erros 500 ainda enviem headers CORS
    // para o browser conseguir ler a resposta de erro
    app.use((err, req, res, next) => {
        const origin = req.headers.origin;
        if (origin && allowedOrigins.includes(origin)) {
            res.setHeader('Access-Control-Allow-Origin', origin);
            res.setHeader('Access-Control-Allow-Credentials', 'true');
        }
        logger.error('[Server Error]', err.message);
        res.status(err.status || 500).json({ error: err.message });
    });

    return app;
}

module.exports = { createApp, allowedOrigins };
