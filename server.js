require('dotenv').config();
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
const { createClient } = require('@supabase/supabase-js');
const { createApp } = require('./app');

// Initialize Supabase with service role key for admin privileges inside webhook
// (também usado para validar o token de login em requireAuth)
const supabase = createClient(
    process.env.SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY
);

const app = createApp({ stripe, supabase });
const PORT = process.env.PORT || 3000;

// Impede que erros não tratados derrubem o servidor inteiro
process.on('uncaughtException', (err) => {
    console.error('[uncaughtException] Servidor não derrubado:', err.message);
});
process.on('unhandledRejection', (reason) => {
    console.error('[unhandledRejection] Promessa não tratada:', reason);
});

app.listen(PORT, () => {
    console.log(`Stripe Backend Server running on port ${PORT}`);

    // Evita hibernação no Render (plano gratuito dorme após 15 min sem requests)
    const RENDER_URL = process.env.RENDER_EXTERNAL_URL || 'https://horizon-back-u0iy.onrender.com';
    if (RENDER_URL) {
        setInterval(() => {
            fetch(`${RENDER_URL}/health`)
                .then(() => console.log('[keep-alive] ping OK'))
                .catch((err) => console.warn('[keep-alive] ping falhou:', err.message));
        }, 14 * 60 * 1000); // a cada 14 minutos
    }
});
