# ROB RUN Radar

Detecta servidores novos (pós-WIPE) do **ROB RUN** assim que aparecem e envia **notificação push para o iPhone**, 24 h por dia, sem computador ligado e sem o jogo aberto.

- Backend: **Cloudflare Workers + Durable Object (SQLite)** — varredura a cada 20 s, plano gratuito, não "dorme".
- App: **PWA (React + TypeScript)** instalável na Tela de Início do iPhone, tema escuro de painel de monitoramento.
- Push: **Web Push padrão (VAPID + aes128gcm)**, o mesmo mecanismo nativo do Safari/iOS 16.4+ — sem conta paga de desenvolvedor Apple.

<p align="center"><img src="docs/radar.png" width="260" alt="Radar"> <img src="docs/historico.png" width="260" alt="Histórico"> <img src="docs/notificacoes.png" width="260" alt="Notificações"></p>

> Projeto não oficial, sem vínculo com a Kefir. Dados de servidores: [ROB RUN Database](https://robrundb.com/servers) (crédito exigido pelos termos do site, exibido no app).

---

## 1. Investigação técnica — de onde vêm os dados

| Pergunta | Resultado da investigação (15/12/2026) |
|---|---|
| Plataforma do jogo | PC / Steam, App ID **4262460** (confirmado pela API da Steam Store), free-to-play, Early Access desde 04/11/2026, desenvolvedora **Kefir**. |
| API oficial pública de servidores? | **Não existe.** A Kefir não publica lista de servidores nem API por servidor. A lista oficial só existe **dentro do jogo** (tela *State Selection*, com busca por ID). |
| Steam (master server / Web API) | A Steam só expõe o **total de jogadores** (`GetNumberOfCurrentPlayers` → ~370 mil no teste). Os "states" do ROB RUN (até 15.000 jogadores cada) rodam no backend próprio da Kefir, não como servidores Steam — não há lista por servidor ali. |
| Backend do jogo direto | Exigiria fazer engenharia reversa do cliente/protocolo autenticado da Kefir (o jogo usa anti-cheat com TPM 2.0 + Secure Boot). **Descartado**: viola os termos de uso e arrisca banimento da conta. |
| Rastreadores de terceiros | **ROB RUN Database (robrundb.com)** lê o jogo continuamente e publica: ID, nome, região, tipo (Fresh Fish/Seasoned), lotação (Low/Medium/Large), **instante exato de abertura** e "visto pela primeira vez". Medição nos dados do próprio site: nas últimas 24 h ele viu servidores novos com **mediana de 4 s** após a abertura (p90: 21 s; 91 % em até 60 s). Os demais sites (robrunwiki.net etc.) atualizam a cada **30 min** → descartados. |
| Regras do robrundb | `robots.txt`: `Allow: /`, `Disallow: /api/`. Termos: reuso livre **com crédito visível**; páginas também servidas em Markdown (`Accept: text/markdown`) para bots/agentes. |

**Fonte escolhida (padrão): a página pública `https://robrundb.com/servers` em Markdown** (~26 kB, `cache-control: no-store`). É permitida pelo robots.txt, respeita os termos (crédito no rodapé do app) e é a fonte mais rápida acessível de forma legítima.

Existe também o JSON `https://robrundb.com/api/servers/latest` (2,5 kB, timestamps em ms, cache de 10 s), que o próprio site usa. Como o `robots.txt` proíbe `/api/` para robôs, **ele vem desligado**. Se o dono do site autorizar (contato em robrundb.com), basta trocar `SOURCE` para `robrundb-api` em `wrangler.jsonc`.

### Como a idade é calculada
A página dá o horário do wipe (UTC, resolução de 1 min) e o tempo "aberto há". Como o wipe é exatamente **7 dias** após a abertura (regra atual da Kefir), `abertura = wipe − 7 d` com erro ≤ 30 s. O "aberto há" é relativo ao momento em que **cada lista** foi gerada (pode estar minutos atrasado), então só serve de checagem: se as duas pistas divergirem (ex.: Kefir mudar o ciclo de 7 dias), o radar passa a usar só o "aberto há". Validado contra os timestamps exatos do JSON (testes em `test/parse.test.ts`).

## 2. Arquitetura

```
 ROB RUN (Kefir) ──► robrundb.com (lê o jogo ~1 min, mediana 4 s)
                           │  GET /servers (Markdown) a cada 20 s
                           ▼
 ┌──────────── Cloudflare (plano gratuito) ────────────┐
 │ Durable Object "Radar" (singleton)                  │
 │  • alarme a cada 20 s → busca → parse → diff         │
 │  • SQLite: servers / notifications / subscriptions   │
 │  • backoff exponencial em erro (até 5 min)           │
 │ Cron * * * * *  → cão de guarda: rearma o alarme      │
 │ Worker: API REST + serve a PWA (static assets)       │
 └───────────────┬─────────────────────────────────────┘
                 │ Web Push (VAPID, Urgency: high)
                 ▼
      web.push.apple.com ──► iPhone (PWA na Tela de Início)
```

### Por que essa stack (e não a sugerida)

| Requisito | Cloudflare Workers + DO ✅ | Node/Fastify no Render/Koyeb (free) | Supabase (pg_cron + Edge Fn) | GitHub Actions cron | Oracle Cloud VM free |
|---|---|---|---|---|---|
| Roda 24/7 sem dormir | Sim (alarme do DO + cron) | **Não**: Render dorme após 15 min sem tráfego; Koyeb free também hiberna | Projeto free **pausa** após 7 dias de inatividade | Sim, mas mínimo de 5 min e atrasos frequentes de 5–15 min | Sim |
| Intervalo de varredura | 20 s (configurável, mín. 15 s) | — | Até segundos, mas 2 serviços | ≥ 5 min ❌ | Qualquer |
| Custo | US$ 0, sem cartão | 0 | 0 | 0 | 0, exige cartão e manutenção de VM |
| Banco | SQLite embutido no DO (transacional, mesma máquina do loop) | Precisaria de outro serviço | Postgres | — | Instalar |
| Hospeda a PWA (HTTPS) | Sim, mesmo deploy | Sim | Não (outro host) | Não | Configurar TLS |

Consumo no plano gratuito: ~4.300 alarmes/dia + 1.440 crons/dia + uso do app ≪ limite de 100 mil requisições/dia.

**Push:** Web Push em PWA instalada funciona no iOS 16.4+ com tela bloqueada e outro app aberto. APNs nativo exigiria app nativo, Mac com Xcode e conta Apple Developer (US$ 99/ano) — sem ganho de latência relevante para este caso.

## 3. Detecção (sem falsos positivos e sem duplicatas)

`src/shared/detect.ts`:
- Chave do servidor = `região:id`. Só é "novo" se **nunca** foi visto (ou se o ID reaparecer com abertura > 6 h diferente = ID reutilizado após wipe).
- Só notifica se a idade estimada for **≤ 5 min** (`NEW_MAX_AGE_SECONDS`). No primeiro boot, os ~200 servidores existentes são guardados **sem** alerta.
- **< 1 min** de vida → notificação prioritária ("🚨 NOVO SERVIDOR (< 1 MIN)!").
- Notificações têm chave única no banco (`notifications.nkey`) → nunca reenviadas; `Topic` do Web Push faz o iOS substituir uma mensagem pendente igual.
- Assinaturas mortas (HTTP 404/410 do serviço de push) são removidas automaticamente.
- Se o layout da página mudar, o parser **falha alto** (erro aparece no app em amarelo) em vez de gerar dados errados.

Campos de cada servidor: ID (`EU 3627` — no jogo aparece como `EU-0 3627`), nome do estado, região (Europa / East US), tipo (Estreantes = Fresh Fish; Veteranos = Seasoned, exige 500+ anos de prisão ou US$ 17,99 gastos), lotação textual, instante de abertura, idade, horário da nossa detecção. **Número exato de jogadores**: não é publicado por nenhuma fonte acessível (o robrundb mostra apenas Low/Medium/Large).

**Entrar no servidor:** não existe link oficial/deep link para um servidor. O app copia o ID; no jogo, abra *State Selection* e busque o ID. No PC há também um botão que abre o jogo pela Steam (`steam://rungameid/4262460`).

## 4. Testes realizados

| Teste | Como | Resultado |
|---|---|---|
| Parser, idade, detecção, dedupe | `npm test` (Vitest, 19 testes) com página real capturada | ✅ |
| Criptografia Web Push | Mensagem criptografada pelo nosso código e **descriptografada pela biblioteca de referência `http_ece`**; assinatura VAPID verificada com o Node crypto | ✅ |
| Ponta a ponta do backend real | `npm run e2e`: Worker + Durable Object + SQLite rodando no `workerd` (runtime da Cloudflare), fonte simulada + serviço de push simulado que descriptografa | ✅ 20/20 verificações (também no GitHub Actions): sem alerta no 1º boot, alerta < 1 min com título prioritário, latência radar→push **13,4 s** (intervalo 15 s), sem duplicata, servidor listado tarde (9 min) ignorado, filtros por região, erro 503 → backoff → reconexão automática, chave VAPID estável |
| Detecção real contra o jogo | `npm run probe` contra robrundb.com ao vivo | ver tabela abaixo |
| UI no iPhone | Playwright emulando iPhone 15 Pro | ✅ sem erros de console |

### Latência medida ao vivo (15/12/2026)

| Servidor | Tipo | Abriu (UTC) | Detectado pelo radar (UTC) | Atraso |
|---|---|---|---|---|
| EU 6515 · Wild Desierto | Fresh Fish | 17:54:30 ±30 s | 17:55:26 | **56 s** |
| EU 2773 · Burning Laguna | Fresh Fish | 18:00:30 ±30 s | 18:00:46 | **16 s** |

Duas detecções reais em ~15 min de medição, ambas dentro da meta de 1 min, sem nenhum alerta falso entre os 200 servidores existentes. Somando a entrega pela Apple (normalmente 1–3 s) e o intervalo de 20 s em produção, a expectativa é **~20 s a ~1,5 min** do nascimento do servidor até a notificação. Amostra pequena: rode `npm run probe` por mais tempo para ter estatística melhor.

**Não testado aqui (depende do seu aparelho):** a entrega final pelo servidor da Apple até o seu iPhone. O código segue o padrão aceito pela Apple e foi validado criptograficamente, mas o teste definitivo é o botão **"Enviar notificação de teste"** no app depois de instalado.

## 5. Implantação (dá para fazer tudo pelo celular)

1. Crie uma conta grátis em **cloudflare.com** (não pede cartão).
2. Em *My Profile → API Tokens → Create Token*, use o modelo **"Edit Cloudflare Workers"**. Copie o token. Anote também o **Account ID** (página inicial do painel, lado direito).
3. No GitHub, neste repositório: *Settings → Secrets and variables → Actions → New repository secret*:
   - `CLOUDFLARE_API_TOKEN` = o token
   - `CLOUDFLARE_ACCOUNT_ID` = o Account ID
4. *Actions → "ROB RUN Radar — testes e deploy" → Run workflow* (com "Publicar" marcado). Ele roda os testes e publica.
5. A URL aparece no log do passo *Deploy*: `https://rob-run-radar.<seu-subdominio>.workers.dev`. Abra `.../api/status` — `"active": true` em até ~30 s.

Pelo computador, alternativa: `cd rob-run-radar && npm ci && npx wrangler login && npm run deploy`.

As chaves VAPID são geradas automaticamente no primeiro acesso e ficam no Durable Object (opcional: fixar com `wrangler secret put VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY / VAPID_SUBJECT`).

## 6. Instalar no iPhone

1. Abra a URL no **Safari** (iOS 16.4 ou mais novo).
2. **Compartilhar → Adicionar à Tela de Início**.
3. Abra o **RR Radar** pelo ícone → aba **Notificações** → **Ativar** → permitir.
4. Toque em **Enviar notificação de teste**: deve chegar em segundos.
5. Em *Ajustes → Notificações → RR Radar*: ative Tela Bloqueada e Banners. Se usa Modo Foco ao jogar, adicione o RR Radar às exceções — **o iOS não permite que PWAs usem "Avisos Críticos"/"Sensíveis ao Tempo"**, então um Foco ativo pode silenciar o alerta.

## 7. Limitações honestas

- **Fonte intermediária:** sem API oficial, dependemos do robrundb.com. Se ele cair ou mudar o layout, o app mostra **INATIVO**/erro (sem alertas falsos). Mitigação possível: pedir ao dono acesso ao JSON (`SOURCE=robrundb-api`), que tem cache de 10 s e timestamps exatos.
- **Latência:** soma de (robrundb ver o jogo: mediana 4 s) + (atualização da página dele, que pode atrasar algumas listas) + (nosso intervalo: até 20 s) + (Apple: normalmente 1–3 s).
- O ciclo de 7 dias pode mudar (a Kefir já avisou); o cálculo de idade se adapta automaticamente.
- iOS: push de PWA é entregue com urgência alta, mas não "crítico" (limite da Apple para apps web).

## 8. Desenvolvimento

```bash
npm ci
npm test            # unit tests
npm run typecheck
npm run e2e         # build + worker real local + fonte/push simulados
npm run probe       # mede detecção real contra robrundb.com (Ctrl+C para sair)
npm run dev:worker  # backend local em :8787  (outra aba: npm run dev → PWA em :5173)
```

Configuração (`wrangler.jsonc → vars`): `POLL_INTERVAL_SECONDS` (padrão 20, mínimo 15), `NEW_MAX_AGE_SECONDS` (300), `SOURCE` (`robrundb-md` | `robrundb-api`).

API: `GET /api/status`, `GET /api/servers?maxAgeMin=60`, `GET /api/notifications`, `GET /api/vapid`, `POST|DELETE /api/subscriptions`, `POST /api/subscriptions/prefs`, `POST /api/subscriptions/test`.
