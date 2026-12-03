[![CI](https://github.com/ftozadori/distributed-wagering-processor/actions/workflows/ci.yml/badge.svg)](https://github.com/ftozadori/distributed-wagering-processor/actions/workflows/ci.yml)

# Jungle Wallet — Processador de Apostas Distribuídas

Serviço financeiro que processa transações de apostas (`BET`, `WIN`, `LOSS`, `REFUND`, `ROLLBACK`) recebidas de múltiplos provedores, por **HTTP** e por **SQS**, mantendo o saldo correto mesmo com mensagens duplicadas, fora de ordem, processadas em paralelo por várias instâncias e com quedas no meio do caminho.

As decisões técnicas, trade-offs e limitações estão em [ARCHITECTURE.md](./ARCHITECTURE.md).

## Stack

| Item | Escolha |
|---|---|
| Runtime / pacotes / testes | Bun 1.x |
| Linguagem | TypeScript (strict) |
| Framework | NestJS 11 |
| Banco | PostgreSQL 16 |
| ORM / migrations | MikroORM 6 |
| Mensageria | AWS SQS (LocalStack 3.8) |
| Dinheiro | `decimal.js` no domínio, `numeric(20,2)` no banco, string no contrato |
| Métricas | Prometheus (`prom-client`) |

## Pré-requisitos

- [Bun](https://bun.sh) 1.x
- Docker + Docker Compose

## Setup

```bash
# 1. Dependências
bun install

# 2. Variáveis de ambiente (o Bun carrega o .env sozinho)
cp .env.example .env

# 3. PostgreSQL + LocalStack (as filas SQS são criadas pelo init script do container)
docker compose up -d
docker compose ps        # os dois serviços devem aparecer "healthy"

# 4. Schema do banco
bun run migration:up

# 5. Aplicação (API HTTP + consumer SQS + publisher da outbox + worker de referências pendentes)
bun run start
```

Conferência rápida: `GET http://localhost:3000/health/ready` deve responder `200` com `postgres: up` e `sqs: up`.

> Se o init script do LocalStack não criar as filas (ex.: arquivo `.sh` salvo com CRLF no Windows), rode `bun run sqs:create-queues`.

## Comandos

| Comando | O que faz |
|---|---|
| `bun run start` | Sobe a aplicação completa |
| `bun run typecheck` | Checagem de tipos (`tsc --noEmit`) |
| `bun run migration:up` / `migration:down` | Aplica / reverte a migration |
| `bun run test` | **Todos** os testes (precisa do Docker ligado) |
| `bun run test:unit` | Só unitários (não precisa de Docker) |
| `bun run test:integration` | Integração com PostgreSQL e SQS reais |
| `bun run test:concurrency` | Concorrência real, incluindo 3 processos separados |
| `bun run test:e2e` | API HTTP de ponta a ponta |
| `bun run test:load` | Teste de carga (relatório JSON; parâmetros em `LOAD_*`, ver ARCHITECTURE.md §18) |
| `bun run sqs:create-queues` | Cria as filas via SDK (alternativa ao init script) |
| `bun run scripts/send-wager-message.ts <walletId> <playerId> [kind] [amount] [ref]` | Publica uma aposta na fila |

Os testes usam um banco separado (`wallet_test`, criado automaticamente) e filas com nome aleatório: não interferem no ambiente de desenvolvimento.

## API

| Método | Rota | Descrição |
|---|---|---|
| `POST` | `/wallets` | Cria carteira (saldo inicial > 0 gera transação `OPENING` + lançamento) |
| `GET` | `/wallets/:walletId` | Saldo e versão |
| `GET` | `/wallets/:walletId/ledger?cursor=&limit=50` | Extrato paginado (cursor opaco e estável, `limit` 1–200) |
| `POST` | `/wallets/:walletId/reconciliation` | Compara saldo materializado × saldo reconstruído pelo ledger |
| `POST` | `/wagering/transactions` | Submete transação (header `Idempotency-Key` obrigatório) |
| `GET` | `/wagering/transactions/:transactionId` | Consulta por id interno |
| `GET` | `/providers/:providerId/wagering/transactions/:externalTransactionId` | Consulta por id do provedor |
| `GET` | `/health/live` | Processo vivo (não toca em dependências) |
| `GET` | `/health/ready` | PostgreSQL e SQS alcançáveis |
| `GET` | `/metrics` | Métricas Prometheus |

### Status HTTP (iguais em todos os endpoints)

| Status | Situação | O provedor deve |
|---|---|---|
| `200` | Processada (também no replay idempotente) | seguir |
| `201` | Carteira criada | seguir |
| `202` | Aceita, aguardando a transação referenciada (`PENDING_REFERENCE`) | consultar depois |
| `400` | Payload inválido | corrigir; não reenviar igual |
| `404` | Recurso inexistente | — |
| `409` | Conflito de idempotência / carteira duplicada | não reenviar; investigar |
| `422` | Rejeitada por regra de negócio (`failureCode` no corpo) | desistir: resultado definitivo |
| `503` | Falha transitória de infraestrutura (`Retry-After`) | reenviar o **mesmo** payload |
| `500` | Erro interno | — |

Erros sempre no formato `{ "error": { "status", "code", "message", "correlationId" } }`.

### Exemplos

**curl (Linux, macOS, Git Bash):**

```bash
curl -X POST localhost:3000/wallets -H 'content-type: application/json' \
  -d '{"playerId":"0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1","initialBalance":{"amount":"1000.00","currency":"BRL"}}'

curl -X POST localhost:3000/wagering/transactions \
  -H 'content-type: application/json' \
  -H 'Idempotency-Key: provider-a:transaction-123' \
  -d '{"providerId":"provider-a","externalTransactionId":"transaction-123",
       "playerId":"0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1","walletId":"<id da carteira>",
       "roundId":"round-987","gameId":"fortune-chimp","kind":"BET",
       "money":{"amount":"25.00","currency":"BRL"}}'
```

**PowerShell** (o `curl.exe` do PowerShell 5 quebra as aspas do JSON; use `Invoke-RestMethod`):

```powershell
$wallet = Invoke-RestMethod -Method Post -Uri http://localhost:3000/wallets -ContentType 'application/json' `
  -Body (@{ playerId = [guid]::NewGuid().ToString(); initialBalance = @{ amount = '1000.00'; currency = 'BRL' } } | ConvertTo-Json)

bun run scripts/send-wager-message.ts $wallet.id $wallet.playerId BET 25.00
Invoke-RestMethod "http://localhost:3000/wallets/$($wallet.id)"
```

## Mensagem SQS (`wager-transactions.fifo`)

```json
{
  "messageId": "msg-123",
  "type": "WagerTransactionRequested",
  "occurredAt": "2026-07-29T15:00:00.000Z",
  "data": {
    "providerId": "provider-a",
    "externalTransactionId": "transaction-123",
    "idempotencyKey": "provider-a:transaction-123",
    "playerId": "0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1",
    "walletId": "0192f291-27dd-7d3f-8071-5f8685deef37",
    "roundId": "round-987",
    "gameId": "fortune-chimp",
    "kind": "BET",
    "money": { "amount": "25.00", "currency": "BRL" }
  }
}
```

Use `MessageGroupId = walletId`. Eventos de integração são publicados em `wallet-events.fifo`.

## Estrutura

```
src/
├── domain/            regras puras: Money, Wallet, WagerTransaction, ledger, eventos, inbox/outbox
├── application/       casos de uso + portas (interfaces): WalletStore, WalletQueries, EventBus, Clock, Metrics
├── infrastructure/
│   ├── persistence/   PostgreSQL via MikroORM (SQL explícito, locks, mappers)
│   ├── messaging/     consumer SQS, publisher da outbox, EventBus SQS
│   ├── http/          controllers, mapa de erros, correlationId, ponto de extensão de autenticação
│   └── observability/ logger JSON e métricas Prometheus
├── app.module.ts      composição (injeção de dependência)
└── main.ts
migrations/            schema versionado e reversível
test/
├── unit/              domínio puro
├── integration/       PostgreSQL + SQS reais (caso de uso, consumer, workers, constraints)
├── concurrency/       paralelismo real, incluindo 3 processos separados e SIGKILL
├── e2e/               API HTTP de ponta a ponta
└── support/           banco de teste, fixtures, filas de teste, processo "instância"
```

## Solução de problemas

| Sintoma | Causa / solução |
|---|---|
| `docker compose up` falha com `dockerDesktopLinuxEngine` | Docker Desktop não está aberto |
| Filas não existem no LocalStack | Script `.sh` com CRLF ou sem `#!/bin/bash`; use `bun run sqs:create-queues` |
| LocalStack pede token de autenticação | Versões recentes exigem conta; o compose fixa a `3.8`. Alternativa: MiniStack |
| `curl` no PowerShell retorna 400 "Corpo da requisição inválido" | Aspas do JSON quebradas pelo PowerShell; use `Invoke-RestMethod` ou Git Bash |
| Testes de integração com timeout | Confirme `docker compose ps` com os dois serviços `healthy` |
