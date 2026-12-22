// Chamada ao Gemini com novas tentativas e modelo reserva.
// O Google às vezes responde 503 "high demand" (limite de capacidade dos modelos 2.5).
// Plano: tenta o modelo principal com espera crescente (1s, 2s); se continuar
// sobrecarregado, responde com o modelo reserva. Tudo dentro de um prazo total.

const GEMINI_PRIMARY_MODEL = 'gemini-2.5-flash';
const GEMINI_FALLBACK_MODEL = 'gemini-3.6-flash';
const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1/models';

// Erros passageiros do lado do Google: vale tentar de novo.
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);

const ATTEMPT_PLAN = [
    { model: GEMINI_PRIMARY_MODEL, backoffMs: [1000, 2000] },
    { model: GEMINI_FALLBACK_MODEL, backoffMs: [1000] },
];

// Não começa uma tentativa nova se sobrar menos que isto do prazo total.
const MIN_ATTEMPT_MS = 4000;

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function geminiUrl(model) {
    return `${GEMINI_BASE_URL}/${model}:generateContent`;
}

/** Junta os textos da resposta (ignora partes de "pensamento", se vierem). */
function extractText(data) {
    const parts = data?.candidates?.[0]?.content?.parts;
    if (!Array.isArray(parts)) return '';
    return parts
        .filter((p) => typeof p?.text === 'string' && !p.thought)
        .map((p) => p.text)
        .join('');
}

/**
 * Resultado:
 *  { ok: true, text, model, attempts }
 *  { ok: false, reason: 'busy' | 'timeout' | 'error', status?, attempts }
 */
async function generateWithRetry({
    fetchImpl,
    apiKey,
    payload,
    logger = console,
    sleep = defaultSleep,
    timeoutMs = 25000,
    clock = Date.now,
}) {
    const deadline = clock() + timeoutMs;
    let attempts = 0;
    let last = null;

    for (const { model, backoffMs } of ATTEMPT_PLAN) {
        for (let i = 0; i <= backoffMs.length; i++) {
            const wait = i > 0 ? backoffMs[i - 1] : 0;
            if (attempts > 0 && deadline - clock() < wait + MIN_ATTEMPT_MS) {
                return { ok: false, ...last, attempts };
            }
            if (wait) await sleep(wait);

            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), Math.max(deadline - clock(), 0));
            attempts += 1;

            let response;
            try {
                response = await fetchImpl(geminiUrl(model), {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
                    body: JSON.stringify(payload),
                    signal: controller.signal,
                });
            } catch (error) {
                clearTimeout(timer);
                if (error?.name === 'AbortError') {
                    logger.error(`[Gemini] Timeout: passou de ${timeoutMs / 1000}s (${model}, tentativa ${attempts})`);
                    return { ok: false, reason: 'timeout', attempts };
                }
                logger.error(`[Gemini] Falha de rede (${model}, tentativa ${attempts}):`, error?.message);
                last = { reason: 'busy' };
                continue;
            }
            clearTimeout(timer);

            if (response.ok) {
                const data = await response.json();
                if (model !== GEMINI_PRIMARY_MODEL || attempts > 1) {
                    logger.warn(`[Gemini] Respondeu com ${model} após ${attempts} tentativa(s).`);
                }
                return { ok: true, text: extractText(data), model, attempts };
            }

            const errorData = await response.json().catch(() => ({}));
            logger.error(`[Gemini] Erro ${response.status} (${model}, tentativa ${attempts}):`, errorData?.error?.message || errorData);

            if (RETRYABLE_STATUS.has(response.status)) {
                last = { reason: 'busy', status: response.status };
                continue;
            }
            if (response.status === 404) {
                // Modelo indisponível: pula direto para o próximo.
                last = { reason: 'error', status: 404 };
                break;
            }
            // 400, 401, 403...: tentar de novo não resolve.
            return { ok: false, reason: 'error', status: response.status, attempts };
        }
    }

    return { ok: false, ...last, attempts };
}

module.exports = {
    generateWithRetry,
    extractText,
    geminiUrl,
    GEMINI_PRIMARY_MODEL,
    GEMINI_FALLBACK_MODEL,
    RETRYABLE_STATUS,
};
