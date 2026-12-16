# Backend API Documentation

Este documento detalha todas as rotas disponíveis no backend (Stripe, Gemini AI e utilitários). Todas as rotas (exceto `/health`) devem ser acessadas usando o prefixo da sua URL base (ex: `http://localhost:3000`).

---

## Autenticação (rotas protegidas)

As rotas `create-checkout-session`, `cancel-subscription` e `gemini/generate` exigem login.

- Envie o token da sessão do Supabase: `Authorization: Bearer <access_token>` (no front: `supabase.auth.getSession()` → `session.access_token`).
- O servidor valida o token com `supabase.auth.getUser(token)` e usa **o id do usuário do token**. Qualquer `userId` enviado no corpo é **ignorado**.
- `401 Unauthorized`: sem cabeçalho, formato diferente de `Bearer <token>`, token inválido ou expirado.
- `503 Service Unavailable`: o servidor não conseguiu falar com o Supabase Auth (a rota não é liberada).
- O webhook do Stripe e o `/health` **não** usam login.

---

## 1. Criar Sessão de Checkout (Pagamento)
Cria uma nova sessão de pagamento no Stripe para que o usuário possa assinar o plano Premium. O usuário será redirecionado para esta URL no frontend.

- **Rota:** `/api/stripe/create-checkout-session`
- **Método HTTP:** `POST`
- **Headers:**
  - `Content-Type: application/json`
  - `Authorization: Bearer <access_token do Supabase>` (obrigatório)
- **Body:** nenhum campo obrigatório. O usuário que paga é o dono do token (vai em `metadata.userId` da sessão do Stripe).
- **Retorno de Sucesso (200 OK):**
  ```json
  {
    "url": "https://checkout.stripe.com/..."
  }
  ```
  *(O frontend deve redirecionar o usuário para esta `url` recebida).*
- **Erros Comuns:**
  - `401 Unauthorized`: sem token ou token inválido.
  - `500 Internal Server Error`: Se houver um problema com a chave do Stripe ou comunicação.

---

## 2. Cancelar Assinatura (no fim do período)
Agenda o cancelamento da assinatura do **dono do token** primeiro no Stripe (`stripe.subscriptions.update(id, { cancel_at_period_end: true })`, então a cobrança para) e só depois marca `cancel_at_period_end = true` no banco. O acesso Premium continua até `premium_until`; quando o período acaba, o Stripe manda `customer.subscription.deleted` e o webhook volta o usuário a `trial`.

A assinatura vem de `users.stripe_subscription_id`; se faltar ou já estiver encerrada, o server procura uma assinatura ativa pelo `stripe_customer_id` do usuário. Nunca vem do corpo do pedido. Repetir o pedido é seguro.

- **Rota:** `/api/stripe/cancel-subscription`
- **Método HTTP:** `POST`
- **Headers:**
  - `Content-Type: application/json`
  - `Authorization: Bearer <access_token do Supabase>` (obrigatório)
- **Body:** nenhum campo (`userId` ou `subscriptionId` no corpo são ignorados).
- **Retorno de Sucesso (200 OK):**
  ```json
  {
    "message": "Cancelamento agendado. O acesso continua até o fim do período pago.",
    "cancel_at_period_end": true,
    "subscription_ends_at": "2027-01-31T00:00:00.000Z"
  }
  ```
- **Erros Comuns** (corpo `{ "error": "...", "code": "..." }`):
  - `401 Unauthorized`: sem token ou token inválido.
  - `409 NO_SUBSCRIPTION`: nenhuma assinatura ativa no Stripe para este usuário (ex.: Premium dado à mão). Nada muda.
  - `502 STRIPE_ERROR`: o Stripe não respondeu ou recusou. O banco **não** é marcado; tente de novo.
  - `500`: o Stripe agendou, mas falhou gravar no banco; repetir o pedido corrige.

---

## 3. Webhook do Stripe (Automático)
Esta rota **NÃO** deve ser chamada manualmente pelo seu frontend. Ela é chamada pelos servidores do Stripe. É a **única** fonte de verdade do Premium: o navegador não grava mais a assinatura.

- **Rota:** `/api/stripe/webhook`
- **Método HTTP:** `POST`
- **Eventos tratados** (cadastrar estes no painel do Stripe):
  | Evento | Efeito em `users` |
  |---|---|
  | `checkout.session.completed` | `subscription_status='premium'`, `premium_until` = fim do período da assinatura (reserva: +1 mês se o Stripe não responder), grava `stripe_customer_id` e `stripe_subscription_id`, `cancel_at_period_end=false`. |
  | `invoice.paid` | `premium_until` = fim do período pago (linhas da fatura). Nunca encurta (eventos fora de ordem). Usuário achado por `subscription_details.metadata.userId` → `stripe_subscription_id` → `stripe_customer_id`. |
  | `customer.subscription.updated` | Mudança pelo portal do Stripe (cancelar, reativar, renovar). `cancel_at_period_end` = `cancel_at_period_end` **ou** `cancel_at` preenchido; com `status='active'`, estende `premium_until` até o fim do período (nunca encurta). Nunca tira acesso. Ignora status `incomplete`/`incomplete_expired`/`canceled`, assinatura de outro cliente do Stripe e assinatura antiga não ativa. |
  | `customer.subscription.deleted` | `subscription_status='trial'`, `premium_until` = fim do período já pago (ou agora, se já passou), `cancel_at_period_end=false`. |
  | `invoice.payment_failed` | Só log. O acesso continua; se o Stripe desistir, chega o `deleted`. |
  Depois de cada atualização chama `refresh_property_freeze(user_id)` (congela imóveis extras, D5). Outros eventos: `200` sem efeito.
- **Regras:**
  - Requer o header `stripe-signature` gerado pelo próprio Stripe.
  - O checkout grava `userId` em `metadata` e em `subscription_data.metadata` (chega nas faturas de renovação).
- **Respostas:**
  - `200`: evento processado ou ignorado.
  - `400 Bad Request`: falha na verificação da assinatura do webhook.
  - `500`: erro ao gravar no banco; o Stripe tenta de novo (os efeitos são idempotentes).

---

## 4. Gemini AI — Gerar Análise de Revenue Management

Proxy server-side para a Google Generative AI (REST API). O frontend envia a mensagem do usuário e os dados do dataset; o **backend monta o prompt completo de Revenue Management** e retorna o texto gerado. A `GEMINI_API_KEY` fica segura no servidor — **não é necessária nenhuma chave de API no frontend**.

- **Rota:** `/api/gemini/generate`
- **Método HTTP:** `POST`
- **Headers:**
  - `Content-Type: application/json`
  - `Authorization: Bearer <access_token do Supabase>` (obrigatório)
- **Plano:** só **Premium** (regra de `lib/plan.js`, igual a `is_premium` no banco: conta ativa E `premium_until` no futuro OU `subscription_status='premium'`). Plano grátis recebe:
  ```json
  { "error": "Recurso exclusivo do plano Premium.", "code": "PREMIUM_REQUIRED" }
  ```
  com status `403`, sem chamar a IA. Ordem das checagens: login (401) → plano (403) → corpo (400).
- **Parâmetros (Body / JSON):**

| Campo | Tipo | Obrigatório | Descrição |
|---|---|---|---|
| `userMsg` | string | ✅ sim | A pergunta/mensagem digitada pelo usuário no chat |
| `datasetContext` | array/object | ❌ não | Dataset de preços (meu preço + concorrentes A e B) |

> **Atenção:** o campo `model` foi removido. O modelo está fixo em `gemini-2.5-flash` no servidor.

- **Exemplo de Body:**
  ```json
  {
    "userMsg": "Qual a melhor estratégia para o fim de semana?",
    "datasetContext": [
      { "data": "2026-03-14", "meu_preco": 350, "concorrente_a": 320, "concorrente_b": 380 }
    ]
  }
  ```

- **O que o backend faz internamente:**
  1. Serializa `datasetContext` como JSON (ou usa `"Nenhum dado de contexto fornecido."`).
  2. Monta um prompt de Revenue Management com papel de especialista em RevPAR, regras de formatação Markdown (H3, `---`, **negrito**, bullet points), e injeta `userMsg` e os dados.
  3. Chama `https://generativelanguage.googleapis.com/v1/models/gemini-2.5-flash:generateContent?key=<GEMINI_API_KEY>` via `fetch` REST (sem SDK).
  4. Extrai o texto em `data.candidates[0].content.parts[0].text` e retorna `{ text }`.

- **Retorno de Sucesso (200 OK):**
  ```json
  {
    "text": "### Análise de Precificação — Fim de Semana\n---\nO seu preço de **R$ 350**..."
  }
  ```
  > O campo `text` é **Markdown puro**. Passe por `marked.parse(data.text)` antes de exibir no HTML.

- **Como chamar no frontend:**
  ```js
  const backendUrl = import.meta.env.VITE_STRIPE_BACKEND_URL || 'http://localhost:3000'

  const response = await fetch(`${backendUrl}/api/gemini/generate`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${session.access_token}`
    },
    body: JSON.stringify({
      userMsg,
      datasetContext: props.datasetContext
    })
  })

  const data = await response.json()
  if (!response.ok) throw new Error(data.error || 'Erro na IA')

  const formattedHtmlText = marked.parse(data.text)
  messages.value.push({ role: 'ai', content: formattedHtmlText })
  ```

- **O que remover do frontend após a migração:**
  - `import { GoogleGenerativeAI } from '@google/generative-ai'`
  - `const apiKey = import.meta.env.VITE_GEMINI_API_KEY` e toda a validação da chave
  - Todo o bloco de montagem do `prompt` e chamada ao SDK
  - A variável `VITE_GEMINI_API_KEY` do `.env` do frontend (não é mais necessária)

- **Erros Comuns:**
  - `401 Unauthorized`: sem token ou token inválido.
  - `400 Bad Request`: O campo `userMsg` não foi enviado no body.
  - `500 Internal Server Error`: `GEMINI_API_KEY` não configurada no servidor, ou erro de rede com a API do Google.
  - `4xx/5xx` repassado da API Gemini: retorna `{ error: "Erro na API do Gemini", details: {...} }`.

---

## 5. Health Check (Verificação de Status)
Uma rota simples de utilidade para garantir que o servidor backend está rodando e respondendo corretamente.

- **Rota:** `/health`
- **Método HTTP:** `GET`
- **Parâmetros:** Nenhum.
- **Retorno de Sucesso (200 OK):** Retorna o texto simples `"Stripe Backend is running!"`.
