# Antes da primeira rodada real

Checklist para a primeira vez que a esteira roda de verdade, da demanda ao pull request:

```text
demanda → especificar → validar o plano → abrir o card → rodar no container → gerar o código → PR → aprovador
```

Até aqui código, GitHub, Docker e modelo foram **simulados** nos testes. A primeira rodada troca a simulação pela realidade. Cada passo diz o comando, o resultado esperado e o que fazer se não for. Os passos 1, 2 e 5 são do operador (VPS e painel); os outros, no chat do Chief, e **nenhum gasta tokens** até o passo 6.

## 1. A imagem do sandbox existe (VPS)

```bash
docker image ls | grep -i sandbox
```

```bash
grep SANDBOX_IMAGE /opt/super-factory/.env
```

Esperado: `super-factory-sandbox:latest` na lista e a linha `SUPER_FACTORY_SANDBOX_IMAGE=super-factory-sandbox:latest` (sem `#`) no `.env`. Se a imagem não aparece:

```bash
sudo bash /opt/super-factory/deploy/construir-sandbox.sh
```

(`--com-browser` se os cards precisam abrir o app no navegador; `--python 3.13` se o projeto exige Python novo.) Sem a imagem, o preflight dá **BLOCKED** com este mesmo conserto, antes de abrir qualquer card.

O script também cria a **âncora** `super-factory-sandbox-ancora`: um container parado em `sleep infinity` (sem rede, só leitura, 16 MB) que usa a imagem. Muitas VPS vêm com um cron de limpeza (`/etc/cron.d/docker-image-prune`, com `docker image prune -af --filter "until=24h"`) que apaga toda imagem sem container. Com a âncora de pé, a imagem do sandbox não é apagada. O `atualizar.sh` confere a âncora a cada atualização e a recria se faltar. Para conferir na mão:

```bash
docker ps --filter name=super-factory-sandbox-ancora
```

```bash
sudo bash /opt/super-factory/deploy/ancorar-sandbox.sh
```

## 2. Tetos baixos na primeira vez (`/opt/super-factory/.env`)

Os padrões (600 mil tokens por card, 2 milhões por onda, 6 milhões por dia) são largos demais para uma estreia:

```bash
SUPER_FACTORY_MAX_TOKENS_CARD=250000
SUPER_FACTORY_MAX_TOKENS_ONDA=600000
SUPER_FACTORY_MAX_TOKENS_DIA=1000000
```

Depois de mexer no `.env`, recrie o container (`sudo bash /opt/super-factory/deploy/atualizar.sh`). Passou do teto, o card para com o motivo e nada novo começa. Suba os tetos depois, com o que a primeira rodada mostrar que um card custa (`lerCusto`).

## 3. Diagnóstico que não gasta nada (chat do Chief)

Peça, para o repositório da rodada (`owner/repo`):

| Peça | Esperado | Se não for |
|---|---|---|
| `verificarTokenGithub` | Escrita em conteúdo, PRs e issues: ok | A mensagem diz qual permissão falta. Em organização com SSO, o token clássico precisa ser autorizado para ela |
| `diagnosticarProntidaoGithub` | Testes e lint reconhecidos; mostra se a `main` exige PR | O que faltar vira nota, não bloqueio (exceto a proteção: passo 4) |
| `validarSandbox` | **PASS** | BLOCKED diz o conserto (imagem ausente, Python antigo, ferramenta que falta) |

## 4. A `main` exige pull request (GitHub)

Em Settings → Rules → Rulesets, uma regra para a `main` do repositório da rodada, com:

- **Require a pull request before merging**: 0 aprovações se você trabalha sozinho (com 1, você não consegue mesclar o próprio PR).
- **Block force pushes** e **Restrict deletions**.
- **Lista de bypass vazia.** O token da Factory é seu, de dono do repositório: sem isso a regra não vale para ele.

É o que faz o gate do merge ser da plataforma, e não só da boa vontade do agente. A Factory só cria branch (`factory/c-N-…`) e PR; nunca escreve na `main`.

## 5. A chave do construtor (painel)

Settings → Chaves e acessos: `ANTHROPIC_API_KEY` (ou `SUPER_FACTORY_BUILDER_MODEL`, para outro modelo). Sem ela a execução para logo na entrada, com a mensagem dizendo isso.

## 6. O primeiro card (chat do Chief)

1. **Pedidos de decisão abertos:** `lerDecisoes`. Responda com o **seu nome**: "D-22, opção A, decidido por Júlio". O Chief recusa responder sem o nome de uma pessoa (nome de papel da Factory não vale).
2. **Card parado por ambiente:** peça para mover de `blocked` para `ready` (a triagem precisa passar de novo) e inicie a onda **passando o repositório**, porque o quadro é um só para todos os projetos.
3. **Escolha um primeiro card pequeno e testável** (um bug com teste, uma validação). O `PASS` de um critério só existe com teste apontado no diff e a suíte verde: um card de auditoria ou de documentação tende a terminar com critérios sem resultado conclusivo.
4. **Acompanhe com `lerOnda`.** O campo `aguardaPessoa` diz o que falta de uma pessoa: revisar e mesclar os PRs (de baixo para cima, se houver pilha), card parado e o motivo, pedido de decisão, disjuntor.

## Se algo falhar

| O que aparece | Causa | O que fazer |
|---|---|---|
| BLOCKED: imagem do sandbox não existe | Imagem apagada ou nunca construída | Passo 1 |
| BLOCKED: imagem do sandbox não existe, **mas `docker image ls` na VPS mostra a imagem** | A Factory não está enxergando o mesmo Docker do host (socket não montado no container, ou outro daemon), ou o nome no `.env` difere do da imagem | Veja "Diagnóstico: a imagem existe e a Factory não a vê" abaixo |
| BLOCKED: o projeto exige Python >= X | Imagem com Python mais antigo | `construir-sandbox.sh --python X` |
| BLOCKED: o sandbox não tem `uv` | Imagem construída antes do suporte a uv | `sudo bash /opt/super-factory/deploy/construir-sandbox.sh` (a imagem nova traz o uv) |
| "Parou em Receber o pedido" com `ANTHROPIC_API_KEY` | Sem chave do construtor | Passo 5 |
| Disjuntor aberto em `owner/repo` | 3 execuções seguidas paradas (ou 5 na hora) | Leia o motivo de cada parada (`lerCard`), resolva a causa e só então `retomarDisjuntor`, com o seu nome |
| Teto de tokens atingido | O card gastou o que o passo 2 permite | A mensagem diz qual variável subir; `0` desliga o teto |
| Clone falhou, token sem acesso | Permissão ou SSO do token | `verificarTokenGithub` (passo 3) |
| Mensagem grande (um plano colado inteiro, mais de ~27,5 mil tokens) | Não é erro: a Factory encurta a mensagem, guarda o texto inteiro num anexo e o Chief lê o resto com `lerAnexo`, parte por parte | Nada. Se quiser que textos maiores cheguem inteiros ao modelo, suba `SUPER_FACTORY_LIMITE_CONTEXTO` (gasta mais por chamada). Texto que é do projeto rende mais no repositório (`docs/`) |
| Critério `NOT_RUN` | O construtor não apontou teste, ou o teste não está no diff | Revisão humana no PR: é cobertura declarada, não prova |

## Diagnóstico: a imagem existe e a Factory não a vê

Na VPS, nesta ordem (todos só leem):

```bash
docker image ls | grep -i sandbox
```

```bash
docker exec super-factory printenv | grep -E 'SANDBOX|DOCKER'
```

```bash
docker inspect super-factory --format '{{range .Mounts}}{{.Source}} -> {{.Destination}}{{"\n"}}{{end}}'
```

O terceiro é o teste definitivo, e usa exatamente o caminho que a Factory usa para falar com o Docker:

```bash
docker exec super-factory sh -c 'cd /app && node -e "const D=require(\"dockerode\");new D().getImage(process.env.SUPER_FACTORY_SANDBOX_IMAGE||\"node:22-bookworm\").inspect().then(i=>console.log(\"OK\",i.Id.slice(0,19)),e=>console.log(\"ERRO\",e.statusCode,e.message))"'
```

| Resultado | Causa | Conserto |
|---|---|---|
| 1º vazio | A imagem foi apagada por uma limpeza de imagens (`prune`), em geral um cron em `/etc/cron.d/` | `sudo bash /opt/super-factory/deploy/construir-sandbox.sh`, que reconstrói e cria a âncora que impede a próxima limpeza de apagá-la |
| 2º sem `SUPER_FACTORY_SANDBOX_IMAGE`, ou com outro nome | O `.env` não chegou ao container, ou o nome tem um erro | Corrija a linha no `.env` e recrie o container (`atualizar.sh`) |
| 3º sem `/var/run/docker.sock` | O compose instalado na VPS (`/docker/super-factory/docker-compose.yml`) não monta o socket | Acrescente `- /var/run/docker.sock:/var/run/docker.sock` em `volumes:` e recrie |
| O teste definitivo diz `ERRO 404` com a imagem no 1º | A Factory fala com outro daemon | Confira `DOCKER_HOST` no 2º e o socket no 3º |
| O teste definitivo diz `OK` | A imagem é visível: o bloqueio era antigo | Peça ao Chief para rodar `validarSandbox` de novo |

## Depois da rodada

- Revise e mescle (ou feche) os PRs no GitHub. A Factory não faz nenhum dos dois.
- `medirResultadoDosPrs` registra se o PR foi aceito, ajustado ou recusado (alimenta `lerLicoes` e as métricas).
- Apague na VPS os `.env.antes-do-sandbox-*` (guardam chaves antigas): `ls -la /opt/super-factory/.env*`.
