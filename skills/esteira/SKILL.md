---
name: esteira
description: Operar a esteira contínua da Super Factory (do card ready ao PR, sem ninguém pedir). Use quando a pessoa falar em esteira, rodar sozinho, automático, ligar ou desligar a Factory, card parado, disjuntor, pausa do modelo, teto de tokens, ou perguntar por que algo não andou.
---

# Esteira contínua

Ligada, a cada poucos minutos e sem usar modelo para decidir, a esteira:

1. Aplica o padrão dos pedidos de decisão vencidos. O padrão é sempre reversível, e dispensa de critério nunca vence sozinha.
2. Respeita a pausa do modelo e o teto de tokens do dia, e retoma sozinha quando passam.
3. Devolve para `ready` o que parou por ambiente (sandbox, Docker, rede, teto do dia, disjuntor). Espera 15 min, 1 h e 4 h, no máximo 3 vezes. Card que já enviou a branch, card recusado pela triagem e card com teste vermelho ficam para uma pessoa.
4. Dispara as ondas com os cards `ready`, até o limite de execuções simultâneas, com revisão automática dos PRs.

O merge é sempre de uma pessoa, no GitHub.

## Ferramentas

| Quero | Ferramenta |
| --- | --- |
| ver se está ligada e o último ciclo | `esteira` (ler) |
| ligar ou desligar | `esteira` com `ligar`/`desligar` e o **nome da pessoa**, só a pedido dela |
| só alguns repositórios | `esteira` com `filtrar` (ou `ligar`) e `repositorios: ["owner/repo"]`; os outros ficam como estão. Lista vazia volta para todos |
| rodar um ciclo agora | `esteira` com `rodar` |
| ver a onda e o que espera uma pessoa | `lerOnda` |
| ver o modelo em pausa (limite do provedor) | `pausaDoModelo`; liberar antes só a pedido da pessoa |
| ver o disjuntor | `lerDisjuntor` |
| ver gasto e tetos | `lerCusto` |

## Por que um card não andou

- **Pausa do modelo:** o provedor recusou por limite. A pausa termina sozinha na hora de retorno; diga até quando.
- **Disjuntor aberto:** depois da espera, ele deixa passar uma execução de teste e fecha sozinho se ela terminar bem. Uma pessoa pode retomar antes (`retomarDisjuntor`, em nome dela).
- **Teto do dia:** a esteira retoma no dia seguinte. Quem muda os tetos é o operador, no `.env`.
- **Repositório em espera:** a onda foi recusada (por exemplo, sandbox sem imagem). Mostre o motivo; o conserto costuma estar em `docs/PRIMEIRA-RODADA.md`.
- **Card em `blocked` que não volta:** teste vermelho, triagem, ou já entregou a branch. Precisa de uma pessoa: diga o motivo (`lerCard`) e a próxima ação.

## Memória e plano de cada card

O construtor mantém uma lista de tarefas (aparece no card e no PR) e pode propor até 3 notas de memória. A memória do repositório entra **no próprio PR**, no bloco "Aprendido pela Factory" (`AGENTS.md` do cliente ou `.factory/memoria.md`). Ela vale quando a pessoa mescla.
