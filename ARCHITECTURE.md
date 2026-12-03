# Arquitetura e Decisões

Este documento explica **como** o sistema garante as invariantes financeiras e **por que** cada escolha foi feita, incluindo os trade-offs e as limitações conhecidas.

Invariantes globais que guiam tudo:

> não duplicar créditos, não duplicar débitos, não perder eventos confirmados e não permitir saldo negativo — mesmo com mensagens duplicadas, fora de ordem, concorrentes, múltiplas instâncias e quedas antes/depois do commit.

---

## 1. Visão geral

```mermaid
flowchart LR
  P[Provedor] -- HTTP + Idempotency-Key --> API[API Nest]
  P -- WagerTransactionRequested --> Q[(wager-transactions.fifo)]
  Q --> C[Consumer SQS]
  API --> UC[ProcessWagerTransaction]
  C --> UC
  UC -- uma transação SQL --> DB[(PostgreSQL)]
  DB --> OP[Outbox Publisher]
  OP --> E[(wallet-events.fifo)]
  DB --> PR[Worker PENDING_REFERENCE]
  PR --> UC
  C -- falha permanente --> DLQ[(wager-transactions-dlq.fifo)]
```

**HTTP e SQS usam o mesmo caso de uso** (`ProcessWagerTransaction`): as garantias são idênticas nas duas entradas. A única diferença é que a entrada SQS informa `consumerName`/`messageId`, ativando a deduplicação pela inbox.

Dentro de **uma única transação SQL**:

```
1. inbox      INSERT ... ON CONFLICT DO NOTHING          (só SQS) → redelivery? devolve o resultado original
2. lock       SELECT ... FROM wallets WHERE id = ? FOR UPDATE
3. idempot.   já existe transação com essa key/externalId? → replay (mesmo hash) ou 409 (hash diferente)
4. validação  carteira do jogador? mesma moeda?
5. regra      BET/WIN/LOSS/REFUND/ROLLBACK → PROCESSED | REJECTED | PENDING_REFERENCE
6. escrita    INSERT transação + UPDATE carteira (WHERE version = ?) + INSERT ledger + INSERT outbox + inbox processada
COMMIT  (qualquer falha → ROLLBACK de tudo)
```

---

## 2. Camadas (Ports & Adapters)

| Camada | Pasta | Depende de |
|---|---|---|
| Domínio | `src/domain` | nada (sem Nest, sem ORM) |
| Aplicação | `src/application` | domínio + **portas** (interfaces) |
| Infraestrutura | `src/infrastructure` | aplicação, Nest, MikroORM, AWS SDK |

- O domínio segue a regra 6.0: construtor `private` + factories (`create`/`open`/`from`/`enqueue`) e `rehydrate`, que reconstrói estado persistido **sem revalidar transições**.
- Portas: `WalletStore` (escrita transacional), `WalletQueries` (leitura), `EventBus`, `Clock`, `Metrics`.
- Como o domínio e a aplicação não têm decorators, a composição é feita em `app.module.ts` com `useFactory`, e as portas são injetadas por símbolos (interfaces não existem em runtime).
- `Clock` é uma porta para que os testes controlem o tempo (backoff de minutos testado em milissegundos).

---

## 3. ORM, mapeamento do Money e estratégia transacional

**MikroORM 6** (preferencial no desafio). Versão 6 e não 7 por estabilidade e documentação no prazo do desafio.

**Como o ORM é usado.** O domínio é puro, então não há entidades decoradas. O MikroORM fornece:
- `em.fork().transactional(...)`: BEGIN/COMMIT/ROLLBACK, um EntityManager isolado por operação;
- o pool de conexões;
- o `Migrator` (migrations versionadas e reversíveis).

O acesso a dados é **SQL explícito** com parâmetros (`?`), em `postgres-wallet-store.ts`, mais mappers manuais (`row-mappers.ts`).

*Trade-off:* perdemos Unit of Work / Identity Map automáticos e escrevemos mappers à mão. Em troca:
- o domínio não conhece o ORM;
- temos controle exato de `FOR UPDATE`, `FOR UPDATE SKIP LOCKED`, `ON CONFLICT DO NOTHING` e `UPDATE ... WHERE version = ?`;
- conseguimos traduzir violações de constraint específicas pelo nome.

**Money.**

| Onde | Representação |
|---|---|
| Contrato (HTTP/SQS/eventos) | `{ "amount": "25.00", "currency": "BRL" }`, string com escala fixa de 2 |
| Domínio | `Money` imutável sobre `decimal.js` (precisão 40, `ROUND_HALF_EVEN`) |
| Banco | `numeric(20,2)` + coluna `currency char(3)` |
| Leitura | o driver devolve `numeric` como **string**, que vai direto para `Money.from` |

Em nenhum ponto o valor passa por `number`.

A entrada exige **exatamente 2 casas** (`"25"` e `"25.5"` são recusados). Isso evita que o mesmo valor tenha duas representações e, portanto, dois `payloadHash` diferentes (falso conflito de idempotência). Também são recusados `NaN`, `Infinity`, notação científica, string vazia, negativos e zeros à esquerda.

A precisão 40 cobre a soma de dois valores máximos de `numeric(20,2)` sem arredondamento silencioso.

O modelo é multi-moeda (a moeda é validada por ISO-4217 e checada em toda operação), embora o desafio use apenas BRL. Conflitos de moeda são testados.

**Isolamento.** `READ COMMITTED` (padrão do PostgreSQL) + lock pessimista explícito. Como o lock é pego **antes** de qualquer leitura de decisão, cada transação vê o último estado confirmado da carteira.

---

## 4. Concorrência

**Unidade de concorrência: `walletId`. Estratégia: lock pessimista por linha** (`SELECT ... FOR UPDATE`).

- Operações da **mesma** carteira formam fila no lock. Operações de carteiras **diferentes** não se bloqueiam (não há lock global).
- **Cenário obrigatório (100.00, duas BETs de 80.00):** a transação A pega o lock, debita e faz commit. A B, que estava esperando, lê saldo 20.00 e é `REJECTED / INSUFFICIENT_BALANCE`. Resultado: um lançamento de débito.
- **Duplicatas concorrentes** (mesma aposta 50×): ficam na fila do lock; a primeira grava, as outras encontram o registro no passo de idempotência (que ocorre **depois** do lock) e viram replay.

**Por que pessimista e não otimista?** Numa carteira "quente", o otimista gera muitas colisões e retentativas (desperdício e latência imprevisível). O pessimista serializa de forma previsível, e as transações são curtas (poucos statements, sem I/O externo). O custo é o throughput de **uma** carteira ficar limitado ao processamento serial, o que é aceitável: a mesma carteira raramente recebe centenas de operações por segundo.

**Defesa em profundidade** (o banco é a última linha):
1. `FOR UPDATE` serializa por carteira.
2. `UPDATE wallets ... WHERE id = ? AND version = ?`: se a versão mudou, nenhuma linha é afetada e a operação aborta.
3. `UNIQUE (wallet_id, wallet_version)` no ledger: duas mudanças de saldo não podem ter a mesma versão.
4. `CHECK (balance >= 0)` na carteira e no ledger.

**Deadlock.** Cada transação de aposta trava **uma** carteira. O reprocessamento de pendentes trava sempre **carteira → transação**, na mesma ordem do fluxo principal.

**Corrida de inserção entre carteiras diferentes.** Por exemplo, o mesmo `externalTransactionId` enviado com `walletId` diferentes: não há lock em comum, e o `UNIQUE` do banco barra o segundo. O adaptador traduz isso para `DuplicateTransactionError`, e o caso de uso **repete a operação** (até 3×), caindo no caminho de conflito/replay.

**Versionamento.** `version` começa em 1 e só incrementa quando o saldo muda. O lançamento guarda `wallet_version` (a versão **após** a mudança).

---

## 5. Idempotência

- **Fonte da verdade:** header `Idempotency-Key` (HTTP) ou `data.idempotencyKey` (SQS). O padrão recomendado é `{providerId}:{externalTransactionId}`.
- **Persistente:** `UNIQUE (idempotency_key)` e `UNIQUE (provider_id, external_transaction_id)` no PostgreSQL. Nada em memória, então funciona com N instâncias e sobrevive a reinício.
- **`payloadHash`:** SHA-256 (hex, 64 caracteres) do **JSON canônico** do subconjunto de negócio:
  - campos: `providerId, externalTransactionId, playerId, walletId, roundId, gameId, kind, money{amount,currency}, referenceExternalTransactionId`;
  - JSON canônico: chaves em ordem alfabética (recursivo), sem espaços, campos `undefined` omitidos, UUIDs em minúsculas;
  - **não entram:** a própria key, `messageId`, `correlationId`, headers e metadados de transporte.
- **Mesma key + mesmo hash → replay:** devolve a resposta original com `idempotentReplay: true`, inclusive o **saldo observado naquele momento** (guardado em `balance_after`), e não o saldo atual.
- **Mesma key + hash diferente → `409 IDEMPOTENCY_CONFLICT`.** O mesmo vale para o mesmo `(providerId, externalTransactionId)` com outra key.
- **Inbox (SQS):** `PRIMARY KEY (consumer_name, message_id)`. A mensagem reentregue é detectada no `INSERT ... ON CONFLICT DO NOTHING` e devolve o resultado original. A inbox é gravada na **mesma transação** do efeito: se houver rollback, a inbox também some e a reentrega processa normalmente.

---

## 6. Schema: garantias no banco

| Garantia | Constraint / mecanismo |
|---|---|
| Saldo nunca negativo | `CHECK (balance >= 0)` em `wallets`; `CHECK` em `balance_before/after` do ledger |
| Uma carteira por jogador + moeda | `UNIQUE (player_id, currency)` |
| Moeda da operação = moeda da carteira | **FK composta** `(wallet_id, currency) → wallets(id, currency)` em transações e ledger |
| Idempotência | `UNIQUE (idempotency_key)`, `UNIQUE (provider_id, external_transaction_id)` |
| REFUND/ROLLBACK exigem referência | `CHECK (kind NOT IN ('REFUND','ROLLBACK') OR reference_external_transaction_id IS NOT NULL)` |
| Reverter uma vez por tipo | índice único **parcial** `(reference_transaction_id, kind) WHERE status='PROCESSED' AND kind IN ('REFUND','ROLLBACK')` |
| Estado terminal imutável | trigger `BEFORE UPDATE/DELETE` em `wager_transactions` |
| `failure_code` ⇔ REJECTED/FAILED | `CHECK ((status IN ('REJECTED','FAILED')) = (failure_code IS NOT NULL))` |
| Um lançamento por transação | `UNIQUE (transaction_id)` no ledger |
| Lançamento pertence à carteira da transação | FK composta `(transaction_id, wallet_id) → wager_transactions(id, wallet_id)` |
| Aritmética do lançamento | `CHECK (CREDIT: after = before + amount / DEBIT: after = before − amount)` |
| Sem lost update | `UNIQUE (wallet_id, wallet_version)` |
| Ledger append-only | triggers bloqueando `UPDATE`, `DELETE` e `TRUNCATE` |
| Inbox sem duplicata | `PRIMARY KEY (consumer_name, message_id)` |

Índices de trabalho: `(wallet_id, seq)` no ledger (paginação), parcial `next_attempt_at WHERE status='PENDING_REFERENCE'` (worker), parcial `next_attempt_at WHERE published_at IS NULL` (outbox).

Todas essas garantias são testadas com SQL direto, sem passar pela aplicação (`test/integration/schema.test.ts`).

---

## 7. Máquina de estados da `WagerTransaction`

```
PENDING ──────────────┬──► PROCESSED  (terminal)
   │                  ├──► REJECTED   (terminal)
   ▼                  └──► FAILED     (terminal)
PENDING_REFERENCE ────┘
   │  ▲
   └──┘  nova tentativa agendada (backoff)
```

- Toda transação nasce `PENDING` e é decidida dentro da mesma transação SQL em que é criada.
- Só `REFUND` e `ROLLBACK` podem ir para `PENDING_REFERENCE`.
- Transição a partir de estado terminal lança `InvalidTransactionStateError` (erro de programação), e o banco também bloqueia por trigger.
- `OPENING` só pode ser criada por `WagerTransaction.createOpening` (usado por `POST /wallets`). `create()` recusa `OPENING`, então nem a API nem a fila conseguem submetê-la.

---

## 8. Regras de negócio e interpretações adotadas

| Operação | Saldo | Ledger | Regra |
|---|---|---|---|
| BET | débito | 1 DEBIT | saldo insuficiente → `REJECTED / INSUFFICIENT_BALANCE` |
| WIN | crédito | 1 CREDIT | — |
| LOSS | — | nenhum | `PROCESSED` sem mover saldo; publica `WagerTransactionProcessed` |
| REFUND | crédito | 1 CREDIT | só de BET `PROCESSED`, uma vez |
| ROLLBACK | inverso da referência | 1 invertido | de BET (→ CREDIT), WIN (→ DEBIT) ou REFUND (→ DEBIT), uma vez |

A referência é resolvida por `(providerId, referenceExternalTransactionId)` e precisa ter o mesmo provider, jogador, carteira, moeda e rodada, além do **mesmo valor** (sem reversão parcial).

**Interpretações adicionais:**
1. **WIN pode trazer `referenceExternalTransactionId`.** Ele é gravado, mas não é validado nem exigido: o enunciado diz apenas "pode referenciar".
2. **LOSS aceita valor `0.00`.** BET, WIN, REFUND e ROLLBACK exigem valor maior que zero.
3. **Referência existente mas ainda não terminal** (ex.: ela própria `PENDING_REFERENCE`) é tratada como "ainda não chegou": a reversão espera.
4. **Referência não `PROCESSED`** (REJECTED/FAILED) → `REFERENCE_NOT_PROCESSED`: não há o que reverter.
5. **Erros de entrada não são persistidos:** payload malformado, carteira inexistente, carteira de outro jogador e moeda diferente da carteira. A FK composta nem permitiria gravar uma transação em moeda diferente. **Violações de regra de negócio são persistidas como `REJECTED`** (auditáveis, replay devolve o mesmo resultado).
6. **ROLLBACK que deixaria saldo negativo** (ex.: estorno de WIN já gasto) → `REVERSAL_INSUFFICIENT_BALANCE`, código distinto de `INSUFFICIENT_BALANCE`. A Wallet lança o mesmo erro nos dois casos; quem escolhe o código é o caso de uso, que conhece o contexto.

---

## 9. Taxonomia de `failureCode`

Agrupada pela **ação que o provedor deve tomar**:

| Código | Significado | Ação do provedor |
|---|---|---|
| `INSUFFICIENT_BALANCE` | BET maior que o saldo | Desistir (resultado definitivo) |
| `REVERSAL_INSUFFICIENT_BALANCE` | Reversão deixaria saldo negativo | Investigação operacional |
| `REFERENCE_ALREADY_REVERSED` | Referência já revertida por esse tipo | Desistir |
| `REFERENCE_MISMATCH` | Referência de outro provider/jogador/carteira/moeda/rodada | Corrigir e reenviar com novo `externalTransactionId` |
| `INVALID_REFERENCE_KIND` | Tipo não reversível (REFUND só de BET; ROLLBACK de BET/WIN/REFUND) | Corrigir |
| `REFERENCE_NOT_PROCESSED` | Referência rejeitada/falhou | Desistir |
| `REVERSAL_AMOUNT_MISMATCH` | Valor diferente da referência | Corrigir |
| `REFERENCE_NOT_FOUND` | Referência não chegou dentro do limite | Reenviar a referência e depois a reversão (nova key) |
| `PROCESSING_FAILED` | Reservado para falha permanente de infraestrutura (`FAILED`) | — |

Erros de API (`error.code`): `INVALID_INPUT`, `INVALID_MONEY`, `INVALID_WAGER_TRANSACTION`, `CURRENCY_MISMATCH`, `WALLET_PLAYER_MISMATCH` (400); `WALLET_NOT_FOUND`, `TRANSACTION_NOT_FOUND` (404); `WALLET_ALREADY_EXISTS`, `IDEMPOTENCY_CONFLICT` (409); `TRANSIENT_INFRASTRUCTURE_ERROR` (503); `INTERNAL_ERROR` (500).

---

## 10. Referências fora de ordem (`PENDING_REFERENCE`)

- A reversão sem referência é gravada como `PENDING_REFERENCE` (HTTP **202**) e publica `WagerTransactionPendingReference`.
- O worker agendado (`PendingReferenceWorker`, a cada 1s) busca as pendentes vencidas e reprocessa com **as mesmas regras** (`settle`), travando carteira → transação.
- **Política:** backoff exponencial 1s, 2s, 4s, 8s, 16s, 32s e depois 60s (teto), com **limite de 10 tentativas**, o que dá uma janela de cerca de 5 minutos. Justificativa: provedores enviam a referência em segundos; se em 5 minutos ela não chegou, é quase certo que não chegará, e manter a transação aberta indefinidamente só esconde o problema.
- Esgotado o limite: `REJECTED / REFERENCE_NOT_FOUND` + `WagerTransactionRejected`.
- Com várias instâncias, depois de obter o lock o worker **reconfere** se a tentativa ainda está vencida. Isso evita que duas instâncias contem a mesma tentativa duas vezes.

---

## 11. Consumer SQS

`WagerQueueConsumer` com long polling (`WaitTimeSeconds` 10, lotes de 10).

| Resultado | Ação |
|---|---|
| `PROCESSED` / `REJECTED` / `PENDING_REFERENCE` / replay | **ack** (o resultado já está gravado) |
| `IDEMPOTENCY_CONFLICT` | ack (terminal de negócio, logado e contabilizado) |
| Mensagem malformada ou payload inválido | **DLQ imediata**, com `failureReason` nos atributos |
| Transitório (conexão, deadlock, etc.) ou erro inesperado | **retry com backoff** via `ChangeMessageVisibility` (2s, 4s, 8s... até 300s) |
| `ApproximateReceiveCount ≥ 5` | DLQ |

- **Ack somente após o commit:** `DeleteMessage` acontece depois que o caso de uso retorna. Se o processo morrer entre o commit e o ack, a mensagem volta e a inbox devolve o resultado original.
- **Limite antes da DLQ:** 5 tentativas no código **e** `maxReceiveCount: 5` na redrive policy da fila (duas proteções).
- **Payload inválido vai para a DLQ, e não para o ack:** na fila não há ninguém esperando um HTTP 400. Descartar esconderia o erro; na DLQ ele fica disponível para análise e reprocessamento.
- **Ordem:** dentro de um lote, as mensagens do mesmo `MessageGroupId` (= `walletId`) são processadas em sequência, e grupos diferentes em paralelo. É uma otimização: a correção vem do lock no banco.
- **SIGTERM:** `stop()` aborta o long polling, termina a mensagem em andamento e devolve imediatamente (`VisibilityTimeout = 0`) o que foi recebido e não começou. Os workers param em `beforeApplicationShutdown`, **antes** de o ORM ser fechado.

---

## 12. Transactional Outbox

- Os eventos são gravados em `outbox_messages` **na mesma transação** do efeito financeiro: impossível publicar algo que não foi confirmado, ou confirmar algo sem evento.
- **Publisher** (`OutboxPublisher`, a cada 500ms, lotes de 50):
  ```sql
  SELECT ... WHERE published_at IS NULL AND next_attempt_at <= now()
  ORDER BY occurred_at LIMIT 50 FOR UPDATE SKIP LOCKED
  ```
  Ele publica no SQS, marca `published_at` (ou agenda retry) e faz commit.
- **Publicação em lote:** `SendMessageBatch` (10 por chamada, lotes em paralelo). Falhas parciais são tratadas por mensagem: as que falharam vão para retry com backoff e as outras são marcadas como publicadas. As chamadas ao SQS têm timeout (conexão 3s, requisição 15s), para que uma requisição pendurada não segure a transação indefinidamente.
- **Múltiplos publishers:** `SKIP LOCKED` faz cada instância pegar um lote diferente, sem espera e sem publicação dupla em operação normal.
- **Queda depois de publicar e antes do commit:** o rollback destrava as linhas, que continuam pendentes, e outra instância republica. É **at-least-once**: a duplicata é segura porque o evento carrega o mesmo `eventId`, que também é usado como `MessageDeduplicationId` no FIFO e serve de chave de deduplicação para o consumidor.
- **Retry sem limite** (1s dobrando até 5 min): o evento já aconteceu, desistir seria perdê-lo. A métrica `outbox_lag_seconds` expõe um evento preso.
- *Trade-off:* a publicação acontece com a transação aberta (lock segurado durante as chamadas ao SQS). Com lotes pequenos é aceitável, e é o que garante "nunca perder". A alternativa, marcar antes e publicar depois, perderia eventos em uma queda.

**Eventos** (classe abstrata `IntegrationEvent<T>`, uma subclasse por evento, `eventType` e `version` no tipo):

| Evento | Quando |
|---|---|
| `WagerTransactionProcessed` | qualquer transação aplicada, inclusive LOSS e OPENING |
| `WagerTransactionRejected` | rejeição por regra de negócio (inclusive `REFERENCE_NOT_FOUND`) |
| `WalletBalanceChanged` | somente quando o saldo muda (1 por lançamento) |
| `WagerTransactionPendingReference` | primeira vez que a referência está ausente |

O envelope tem `eventId, eventType, aggregateId (walletId), correlationId, causationId, occurredAt (ISO-8601), version, data`. Dinheiro vai sempre como `MoneyProps` (string).

---

## 13. API HTTP

O mapa de status é **único** (`http-error.filter.ts`, um `@Catch()` global) e foi feito para o provedor decidir sem ler mensagem: `400` corrigir, `409` conflito, `422` rejeição definitiva de negócio, `202` pendente, `503` reenviar o mesmo payload (com `Retry-After`). Veja a tabela completa no README.

- **Ledger:** paginação por **keyset** (`WHERE seq > ? ORDER BY seq`), estável mesmo com inserções concorrentes (OFFSET pularia ou repetiria itens). O cursor é o `seq` em base64url, **opaco** para o cliente.
- **Reconciliação:** o saldo materializado e os totais de crédito e débito do ledger vêm de **uma única consulta** (mesmo snapshot). A subtração é feita com `Money`. Divergências **não são corrigidas**: são logadas (`reconciliation_divergence`), contadas (`reconciliation_divergences_total`) e sinalizadas (`consistent: false`).
- **`/health/live`** não toca em dependências: um banco fora não deve fazer o orquestrador reiniciar um processo saudável. **`/health/ready`** checa PostgreSQL e SQS, com timeout de 2s cada.

---

## 14. Autenticação (não implementada: decisão consciente)

A seção 2 do desafio a deixa fora da pontuação. O tempo foi para correção financeira, concorrência e idempotência.

**Ponto de extensão no código:**
- `ProviderIdentityPort` (`authenticate(request) → ProviderIdentity | undefined`), hoje implementado por `NoopProviderIdentity`;
- `ProviderAuthGuard`, global (`APP_GUARD`), que ignora rotas marcadas com `@Public()` (health e métricas).

**Desenho que seria adotado (Keycloak, OIDC):**
1. Cada provedor é um *client* confidencial no Keycloak e obtém um token via **client credentials**.
2. Uma implementação `KeycloakProviderIdentity` valida o JWT (assinatura via JWKS em cache, `iss`, `aud`, `exp`) e extrai o `providerId` de um claim (ex.: `azp`).
3. O guard responde `401` sem token ou com token inválido, e `403` se o `providerId` do body for diferente do token.
4. Mensagens SQS são canal interno confiável, mas o `providerId` continua sujeito às mesmas validações de domínio.

Nenhum controller ou caso de uso muda.

---

## 15. Observabilidade

**Logs estruturados (JSON, uma linha por evento)** via `JsonLogger`:
- acesso HTTP: `method, path, status, durationMs, correlationId, walletId, providerId, transactionId, outcome, failureCode`;
- consumer: `messageId, correlationId, walletId, providerId, transactionId, receiveCount`;
- workers: início/parada, publicação com falha, reprocessamentos.

**Sem payloads financeiros completos nem dados sensíveis:** valores e saldos não são logados (a reconciliação loga só a diferença).

O `correlationId` vem do header `X-Correlation-Id` (ou é gerado), é devolvido na resposta, propagado para os eventos e, no SQS, assume o da mensagem.

**Métricas Prometheus** (`GET /metrics`):

| Exigência | Métrica |
|---|---|
| Transações por status | `wager_transactions_total{source,kind,status,replay}` |
| Duplicatas detectadas | `wager_duplicates_detected_total{kind=idempotent_replay\|inbox_redelivery\|idempotency_conflict}` |
| Retries | `sqs_messages_total{outcome="retry_scheduled"}`, `outbox_publish_total{result="failed"}`, `pending_reference_retries_total`, `wager_concurrency_retries_total` |
| Mensagens em DLQ | `sqs_messages_total{outcome="dead_lettered",reason}` |
| Conflitos de lock | `wallet_lock_contention_total` (espera > 10ms) e histograma `wallet_lock_wait_seconds` |
| Outbox lag | `outbox_lag_seconds`, `outbox_pending_messages` |
| Latência de processamento | `wager_processing_duration_seconds{source,status}` |
| Extra | `wager_pending_references`, `reconciliation_divergences_total`, métricas padrão do processo |

*Nota sobre "conflitos de lock":* com lock pessimista não há conflito com falha; há **espera**. Medimos o tempo de espera pelo `FOR UPDATE` e contamos as aquisições que esperaram outra transação.

---

## 16. Estratégia de testes

Nenhum teste substitui PostgreSQL ou SQS por mock. Os testes de integração usam um banco real (`wallet_test`, recriado com as **migrations reais**) e filas reais com nome aleatório.

| Exigência (seção 13) | Arquivo |
|---|---|
| Money, Wallet, regras, moeda, payload divergente | `test/unit/*` |
| Migrations e constraints | `test/integration/schema.test.ts` |
| Atomicidade wallet/ledger/inbox/outbox | `process-wager.test.ts` (falha injetada na outbox desfaz tudo) |
| Inbox e redelivery; retry e DLQ | `sqs-consumer.test.ts` |
| Publishers concorrentes / dois publishers | `workers.test.ts` |
| Recuperação após reinício | `multi-instance.test.ts` (consumer morto com **SIGKILL**) |
| Mesma aposta 50× → um débito | `wallet-concurrency.test.ts` |
| Cenário da seção 8; carteiras em paralelo | `wallet-concurrency.test.ts` |
| **≥ 3 processos** | `multi-instance.test.ts` (3 processos Bun separados, pools separados) |
| Worker morto depois do commit e antes do ack | `sqs-consumer.test.ts` |
| REFUND/ROLLBACK antes da referência | `process-wager.test.ts`, `workers.test.ts` |
| API HTTP e status | `test/e2e/http-api.test.ts` |

A invariante final **`wallet.balance == saldo reconstruído pelo ledger`** é verificada (`ledgerSnapshot`) ao fim dos cenários de integração e concorrência.

**Determinismo:** o tempo é controlado por `FakeClock`; os testes de concorrência verificam **resultados exatos** (ex.: 100 aceitas / 70 rejeitadas / 40 replays em 3 processos), e não apenas "não quebrou". Os testes de constraint verificam o **nome** da constraint violada. Um teste intermitente encontrado durante o desenvolvimento (relógio falso criado antes dos eventos) foi corrigido na causa, não com retry.

---

## 17. Limitações conhecidas e trade-offs

1. **Status `FAILED` não é atribuído no fluxo síncrono.** Uma falha permanente de infraestrutura faz rollback da transação inteira, então não sobra linha para marcar. O registro auditável fica na **DLQ** (corpo original + motivo). Um job de "reconciliação da DLQ" que grava `FAILED` seria o próximo passo.
2. **Ordem de eventos entre publishers.** Com `SKIP LOCKED`, dois publishers podem publicar eventos da mesma carteira fora da ordem de criação. Consumidores devem usar `walletVersion` (presente em `WalletBalanceChanged`) para ordenar.
3. **Publicação com transação aberta** (seção 12): troca de latência e lock por garantia de não perda.
4. **Throughput de uma carteira quente** é limitado pela serialização no lock (decisão consciente, seção 4).
5. **Crescimento de `inbox_messages` e `outbox_messages`.** Não há job de limpeza; em produção, um particionamento ou expurgo por data (mantendo a janela de deduplicação) seria necessário.
6. **Reversões pendentes não são "acordadas" pela chegada da referência:** dependem do polling com backoff (latência de até 60s no pior caso dentro da janela).
7. **Métricas são por instância** (cada processo expõe o seu `/metrics`); a agregação fica a cargo do Prometheus.
8. **Autenticação** não implementada (seção 14).
9. **Reprocessamento da DLQ** é manual (a mensagem original fica preservada com o motivo).
10. **A outbox não foi validada em vazão contra SQS real** (ver seção 18): no emulador local ela não acompanha a taxa de geração de eventos sob carga máxima.

---

## 18. Teste de carga (`bun run test:load`)

**Metodologia.** O script (`scripts/load-test.ts`) chama o caso de uso diretamente (sem HTTP, para medir o núcleo transacional), contra PostgreSQL e SQS reais, com o publisher da outbox ativo durante toda a execução:

- 200 carteiras com saldo alto (para medir throughput, não rejeições);
- N workers concorrentes em loop fechado, durante X segundos;
- mix de 70% BET / 30% WIN, valores aleatórios de 1.00 a 50.00;
- 5% das requisições são **reenvios** de requisições recentes (exercitam a idempotência);
- uma fração configurável do tráfego vai para **uma única carteira "quente"**.

Ao final, o script espera a outbox esvaziar (até 30s) e confere a consistência de **todas** as carteiras (saldo × ledger). Parâmetros por variável de ambiente: `LOAD_DURATION_S`, `LOAD_CONCURRENCY`, `LOAD_WALLETS`, `LOAD_HOT_SHARE`, `LOAD_DUPLICATE_SHARE`.

**Ambiente.** VM compartilhada com 2 vCPUs (Intel Xeon 2.1 GHz) e 8 GB, com PostgreSQL 16, Bun 1.4 e o emulador de SQS **na mesma máquina**. Os números são **relativos**: servem para comparar cenários, não como capacidade de produção.

**Resultados (15s, concorrência 32):**

| Métrica | 20% na carteira quente | Sem carteira quente |
|---|---|---|
| Requisições | 6.013 | 5.969 |
| Throughput | ~398 req/s | ~397 req/s |
| Latência p50 / p95 / p99 | 17 / 471 / 835 ms | 74 / 144 / 186 ms |
| Taxa de erro | 0% | 0% |
| Replays idempotentes | 292 | 326 |
| Aquisições de lock com espera (> 10ms) | 1.209 | 1.503 |
| Retries por corrida de inserção | 0 | 0 |
| **Carteiras divergentes (saldo ≠ ledger)** | **0** | **0** |
| Publicação da outbox | ~35 eventos/s (não acompanhou) | ~35 eventos/s (não acompanhou) |

**Análise.**
1. **Correção sob carga:** zero erros, zero divergências e todas as duplicatas viraram replay. A invariante principal se manteve.
2. **O throughput (~400 req/s) é igual nos dois cenários:** o limite é a CPU da máquina (2 vCPUs para banco, aplicação e emulador), não o lock.
3. **A carteira quente desloca a latência para a cauda:** p95/p99 sobem bastante (471/835 ms) enquanto o p50 cai (17 ms). As requisições da carteira quente formam fila no `FOR UPDATE` (comportamento esperado da serialização por carteira, seção 4), e as demais ficam com mais banco livre. Sem carteira quente, a cauda é bem mais estreita (p99 186 ms). Uma carteira real com 20% do tráfego total seria anômala; o cenário existe para expor o custo da estratégia.
4. **A outbox não acompanhou no emulador, e o gargalo foi isolado:** medindo `SendMessageBatch` de 200 eventos, uma fila **nova** leva ~850 ms de forma constante, enquanto a **mesma** fila FIFO fica progressivamente mais lenta (0,8 → 5,8 s em 1.000 mensagens). Ou seja, o emulador degrada com o tamanho da fila FIFO. A primeira versão do publisher enviava um evento por chamada; o teste motivou a mudança para lotes de 10, em paralelo, e o timeout nas chamadas. **O lag medido aqui não representa o SQS real** e precisa ser medido em LocalStack/AWS antes de qualquer conclusão. Se ainda assim não acompanhar, os próximos passos são aumentar o lote por instância e rodar mais publishers (o `SKIP LOCKED` já permite escalar horizontalmente).
