# Technical Design Docs

Pasta para documentos técnicos de **arquitetura e implementação** de features do claudin. Diferente de `docs/archive/discovery/` (que mapeia o problema e valida estratégias), aqui mora **a solução**.

## Estrutura

```
docs/tech/
└── <feature>/
    ├── README.md          # overview + status + decisões chave
    └── architecture.md    # design técnico detalhado
```

## Features

| Feature | Status | Discovery |
|---|---|---|
| [`bash-output-filter/`](bash-output-filter/) | Redesenhado (2027-01-01) — uma tabela de linhas de progresso no lugar de 106 filtros; o [plano da v1](../archive/plans/bash-output-filter/README.md) foi para o arquivo | [`docs/archive/discovery/bash-output-filter/`](../archive/discovery/bash-output-filter/) |
| [`web-researcher/`](web-researcher/) | Implementado (2026-05-16) | — |
| [`repo-map/`](repo-map/) | Avaliado e medido (2026-08-16/17) — ranking e closures rejeitados; profundidade dirigida ≤2 segue aberta; 3 implementações irmãs auditadas | probe em [`scripts/bench/repomap/`](../../scripts/bench/repomap/) |
| [`cache/`](cache/) | Clip-frontier shipped (default ON); pesquisa de cache nativo por provider (xAI/Codex/OpenAI) em 2026-08-20 — gap do Grok ainda não medido | — |
| [`responses-websocket/`](responses-websocket/) | Implementado (2026-10-17) — `openWebSocket` para todo WebSocket do repo; Codex por socket com delta, default ON (`CLAUDIN_CODEX_WEBSOCKET=0`) | capturas em [`scripts/bench/ab/`](../../scripts/bench/ab/) |
